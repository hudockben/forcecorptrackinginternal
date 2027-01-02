#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on the Quarry page's Sales Tracking lines (7B-3:
 * api/lib/mathis-actions/kinds/quarry-lines.js), against a real Postgres: a
 * line added (up to ten on one card, all or none), a line changed (or up to
 * ten lines on one card), a line deleted with its day, customer and tons
 * typed, and the Undo of each (one request, all or nothing, the owner's
 * answer to OQ1).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-quarry-lines-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, Sales Tracking's own endpoint
 * (POST /api/data/fct_quarry_sales, api/lib/quarry-entries.js) and the
 * office's correction of a scale-house sale (POST
 * /api/quarry-sales-submissions?action=correct, PR 686), with the neon
 * driver swapped for this pool. The stand-in model never reaches the
 * network; the key below is a placeholder the stub ignores.
 *
 * Covers: who may (every Quarry level and a platform admin; a Quarry
 * Sales-only login and an Intercompany login are offered none and refused);
 * what a card shows (every figure: date, pit, customer, product, tons, price
 * a ton, net, tax, total due, payment, recorded by) and its amber notes (a
 * locked royalty month, a filed sales-tax period, the month a re-date leaves
 * and the one it goes to, worked out again at Undo; more tons than a load, a
 * price over $1,000, a line like one already there); a card made stale by a
 * change on the page (expect); one write for a double confirm, an
 * interrupted confirm found by its receipt; eleven lines refused; a six-line
 * card with one line refused writing nothing, then six once; Undo for 24
 * hours only while every line is as the card left it, refused when one line
 * changed since; a scale-house sale's Price / Ton by the line's own op and
 * its other cells by the office's correction (mirrored on the submission),
 * that correction refused when the row changed since, and its Undo; a
 * payroll line refused; tombstones; an old tab's whole save after the card;
 * two companies with the same username; which turns are offered the tools;
 * the quarry_sales dataset's line id, version and source.
 *
 * Every person, customer, pit and product is invented.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool, types } = require('pg');
types.setTypeParser(1082, v => v);

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-quarry-lines-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
let failOnce = null;
let failAfter = null;
const statements = [];
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  statements.push({ text, values });
  if (failOnce && failOnce.test(text)) { failOnce = null; throw new Error('injected fault'); }
  const rows = await c.query(text, values).then(r => r.rows);
  // The statement ran; its answer is lost on the way back.
  if (failAfter && failAfter.test(text)) { failAfter = null; throw new Error('injected lost answer'); }
  return rows;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

// ── The stand-in model ──────────────────────────────────────────────────────
const sdkPath = require.resolve('@anthropic-ai/sdk');
const sent = [];
let script = null;
let callIndex = 0;
function* eventsFor(turn) {
  yield { type: 'message_start', message: {} };
  let index = 0;
  if (turn.text) {
    yield { type: 'content_block_start', index, content_block: { type: 'text' } };
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: turn.text } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || 'end_turn' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: (body) => {
      sent.push(body);
      const turn = script ? script(body, callIndex++) : { text: 'ok', stop: 'end_turn' };
      const gen = eventsFor(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt      = require('jsonwebtoken');
const auth     = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx     = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const E        = require(path.join(ROOT, 'api/lib/blob-entries.js'));
const QL       = opt('api/lib/mathis-actions/kinds/quarry-lines.js');
const mtools   = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const dataH    = require(path.join(ROOT, 'api/data/[key].js'));
const subH     = require(path.join(ROOT, 'api/quarry-sales-submissions.js'));
const DIVS     = require(path.join(ROOT, 'api/lib/mathis-data/divisions.js'));
const officeTime = require(path.join(ROOT, 'api/lib/report-schedule-time.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else   { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const flat = c => JSON.stringify(c);
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const CONSOLE_OUT = { warn: console.warn, error: console.error };
const quiet = async fn => {
  if (process.env.QL_LOUD) return fn();
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, CONSOLE_OUT); }
};
const STAMPS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const bare = e => { const o = Object.assign({}, e); for (const k of STAMPS) delete o[k]; return o; };

const CO = 'MATHQLTEST';
const CO2 = 'MATHQLTWO';
const S = (key, co = CO) => `${co}:${key}`;
const SK = 'fct_quarry_sales';
const TODAY = officeTime.localDate(new Date(), 'America/New_York');

// One login per Quarry level, a platform admin, a Quarry Sales-only login
// (the scale house), an Intercompany login, and in company two a login with
// the same username as the level 3.
const PEOPLE = {
  L1: { co: CO, roles: { quarry: 'level1' }, username: 'ql.l1' },
  L2: { co: CO, roles: { quarry: 'level2' }, username: 'ql.l2' },
  L3: { co: CO, roles: { quarry: 'level3' }, username: 'ql.l3' },
  ADMIN: { co: CO, roles: { quarry: 'admin' }, role: 'admin', username: 'ql.admin' },
  PLAT: { co: CO, roles: null, platform: true, username: 'ql.plat' },
  QS: { co: CO, roles: { quarry_sales: 'level1' }, username: 'ql.sales' },
  IC: { co: CO, roles: { intercompany: 'level2' }, username: 'ql.ic' },
  TWIN: { co: CO2, roles: { quarry: 'level3' }, username: 'ql.l3' },
};
const U = {};

async function cleanUp() {
  for (const co of [CO, CO2]) {
    await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [co + ':%']).catch(() => {});
    for (const t of ['record_tombstones', 'record_tombstone_rejects', 'quarry_sales_entries', 'quarry_sales_submissions']) {
      await q(`DELETE FROM ${t} WHERE company_code = $1`, [co]).catch(() => {});
    }
    await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
    await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [co]);
    await q('DELETE FROM mathis_action_log WHERE company_code = $1', [co]);
    await q('DELETE FROM mathis_actions WHERE company_code = $1', [co]);
    await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [co]);
    await q('DELETE FROM mathis_threads WHERE company_code = $1', [co]);
    await q('DELETE FROM mathis_usage WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_gaps WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Company One', '{quarry,quarry_sales,intercompany}')", [CO]);
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Company Two', '{quarry}')", [CO2]);
  for (const [k, p] of Object.entries(PEOPLE)) {
    const role = p.platform ? 'admin' : (p.role || 'level1');
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [p.username, p.co, role, p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform)]))[0].id;
    U[k] = { id, username: p.username, co: p.co, token: jwt.sign({ userId: id, username: p.username, name: p.username, companyCode: p.co, role,
      divisionRoles: p.roles || undefined, isPlatformAdmin: Boolean(p.platform) }, process.env.JWT_SECRET) };
  }
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, who, rev) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const headers = { authorization: 'Bearer ' + U[who].token };
  if (rev !== null) headers['x-fct-page-rev'] = String(rev || '1');
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body, headers };
  await h(req, res);
  return res;
}
const act = (body, who) => quiet(() => call(actHandler, 'POST', '/api/ai/mathis-actions', body, who));
let ridN = 0;
const pageRid = () => `qlpage${process.pid}.${++ridN}`;
// The Quarry page's own requests (build 1): one op with its rid.
const pageOp = (who, body) => quiet(() => call(dataH, 'POST', `/api/data/${SK}?key=${SK}`, Object.assign({ rid: pageRid() }, body), who));
// A tab opened before the page's build 1: the whole list, no build.
const oldTabSave = (who, rows) => quiet(() => call(dataH, 'PUT', `/api/data/${SK}?key=${SK}`, { value: rows }, who, null));
const correctCall = (who, id, set) => quiet(() => call(subH, 'POST', `/api/quarry-sales-submissions?action=correct&id=${id}`, { set }, who));
const pool_sql = makeSql(pool);

const seedKey = (key, value, co = CO) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - interval '1 minute')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key, co), JSON.stringify(value)]);
const blob = async (key = SK, co = CO) => { const r = await q('SELECT value FROM app_data WHERE key = $1', [S(key, co)]); return r.length ? r[0].value : undefined; };
const lines = async (co = CO) => { const v = await blob(SK, co); return Array.isArray(v) ? v : []; };
const lineOf = async (id, co = CO) => (await lines(co)).find(e => e && e.id === id) || null;
const tombOf = async (id, co = CO) => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'quarry_sale' AND scope = $2 AND record_id = $3`, [co, SK, id]))[0];
const receiptOf = async rid => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'quarry_sale_req' AND record_id = $2`, [CO, rid]))[0];
const mirror = async id => (await q('SELECT * FROM quarry_sales_entries WHERE company_code = $1 AND id = $2', [CO, id]))[0];
const subOf = async id => (await q('SELECT *, work_date::text AS d FROM quarry_sales_submissions WHERE id = $1', [id]))[0];
const isWrite = t => /WITH s AS \(/.test(t) && /blob_write_leases/.test(t) && /INSERT INTO app_data/.test(t);
const writes = () => statements.filter(s => isWrite(s.text)).length;

async function authzOf(who) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + U[who].token } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(who) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [U[who].co, U[who].id]))[0].id);
}
let turnSeq = 0;
const turnId = () => `qlt-${Date.now().toString(36)}-${++turnSeq}`;
async function fresh() {
  await q(`UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 hours'
           WHERE company_code = ANY($1::text[]) AND event IN ('proposed', 'confirmed', 'refused', 'stale')`, [[CO, CO2]]);
}
async function propose(who, tool, input, o = {}) {
  await fresh();
  const authz = await authzOf(who);
  const thread = o.thread || await newThread(who);
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: U[who].co, userId: U[who].id, threadId: thread });
  const out = await quiet(() => actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + U[who].token, threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: o.today || TODAY, attachments: [], openNeeds, multi: true,
  }, tool, input));
  return Object.assign(out, { thread });
}
const CAPS = ['files', 'multi'];
const confirm = (who, card, extra) => act(Object.assign({ op: 'confirm', id: card.id, thread: card.thread, caps: CAPS }, extra || {}), who);
// An Undo answers with its own card (a new id) when one is offered, else the card as it was with why not.
const undo = async (who, card) => Object.assign(await act({ op: 'undo', id: card.id, thread: card.thread, caps: CAPS }, who), { orig: card });
const cancel = (who, card) => (card ? act({ op: 'cancel', id: card.id, thread: card.thread, caps: CAPS }, who) : null);
async function age(card, hours) { await q('UPDATE mathis_actions SET finished_at = NOW() - make_interval(hours => $2::int) WHERE id = $1', [card.id, hours]); }
const rowsOf = card => (card.blocks || []).flatMap(b => b.rows || []);
const rowOf = (card, key, i = 0) => ((card.blocks || [])[i] ? (card.blocks[i].rows || []).find(r => r.key === key) : null) || null;
const undoOffered = c => Boolean(c && c.body && c.body.card && c.body.card.result && c.body.card.result.undo && c.body.card.result.undo.offered);
const done = c => Boolean(c && c.body && c.body.card && c.body.card.status === 'done');
const statusOfC = c => (c && c.body && c.body.card ? c.body.card.status : (c && c.body && c.body.error));
const resultOf = c => (c && c.body && c.body.card && c.body.card.result) || {};
const isCard = r => Boolean(r && r.card && r.card.status === 'proposed');
const withThread = (uc, card) => { if (uc) uc.thread = card.thread; return uc; };
const undoCard = u => { const c = u && u.body && u.body.card; return c && u.orig && c.id !== u.orig.id && c.status === 'proposed' ? withThread(c, u.orig) : null; };

// ── The records ─────────────────────────────────────────────────────────────

const CREATE = 'propose_quarry_sale_line', EDIT = 'propose_quarry_sale_line_change', DEL = 'propose_quarry_sale_line_delete';
const LISTS = {
  location: [{ id: 'loc-1', name: 'Sample Pit One' }, { id: 'loc-2', name: 'Sample Pit Two' }],
  employees: [{ id: 'emp-1', name: 'Test Foreman One', rate: 31.5 }],
  customer: [{ id: 'cus-1', name: 'Sample Customer A', taxable: true, taxRate: '6' }, { id: 'cus-2', name: 'Sample Customer B', taxable: false, taxRate: '' }],
  product: [{ id: 'prd-1', name: 'Sample Quarry Product' }, { id: 'prd-2', name: 'Sample Quarry Stone' }],
  equipment: [], tasks: [],
};
const line = (id, extra = {}) => Object.assign({
  id, date: '2026-12-02', locationId: 'loc-1', locationName: 'Sample Pit One', employeeId: 'emp-1', employeeName: 'Test Foreman One',
  customerId: 'cus-1', customerName: 'Sample Customer A', productId: 'prd-1', productName: 'Sample Quarry Product', tons: 22, payment: 'Cash', pricePerTon: 18.5,
}, extra);
const BASE = () => [
  line('o1'),
  line('o2', { date: '2026-12-03', customerId: 'cus-2', customerName: 'Sample Customer B', tons: 12, pricePerTon: 20, payment: 'Credit' }),
  line('tsq-77-a', { date: '2026-12-04', tons: 5 }),
];
let SUB = null;   // a scale-house sale's submission id (its line qss-<id>-row)
async function seedAll(co = CO) {
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [co + ':%']).catch(() => {});
  for (const t of ['record_tombstones', 'quarry_sales_entries', 'quarry_sales_submissions']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [co]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
  await seedKey('fct_quarry_lists', LISTS, co);
  await seedKey(SK, BASE(), co);
  if (co !== CO) return;
  const [s] = await q(`INSERT INTO quarry_sales_submissions (company_code, user_id, username, status, work_date, location_id, location_name,
             employee_id, employee_name, customer_id, customer_name, product_id, product_name, tons, payment, price_per_ton, amount_charged)
           VALUES ($1, $2, 'ql.sales', 'submitted', '2026-12-05', 'loc-1', 'Sample Pit One', 'emp-1', 'Test Foreman One',
             'cus-2', 'Sample Customer B', 'prd-1', 'Sample Quarry Product', 20, 'Cash', 10, 200) RETURNING *`, [CO, U.QS.id]);
  SUB = s.id;
  await quiet(() => subH._test.injectSalesRow(pool_sql, CO, s));
}
const QSS = () => `qss-${SUB}-row`;
const lockMonth = (key, k) => seedKey(key, { [k]: { lockedAt: '2026-12-20T12:00:00Z', lockedBy: 'ql.admin' } });

// ── Wiring ──────────────────────────────────────────────────────────────────

const KINDS = ['quarry.sale.create', 'quarry.sale.edit', 'quarry.sale.delete', 'quarry.sale.restore'];
async function wiring() {
  section('Wiring: the kinds and tools');
  ok('kinds/quarry-lines.js is registered: every kind is a row kind', Boolean(QL) && KINDS.every(k => rowKinds.isRowKind(k)), KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…family quarry-sales (with one\'s own sale drafts), records quarry-sales-lines, home quarry',
    KINDS.every(k => rowKinds.isRowKind(k) && rowKinds.spec(k).family === 'quarry-sales' && rowKinds.spec(k).records === 'quarry-sales-lines'));
  ok('…the console knows the records kind, with its words for the panel', registry.RECORDS_KINDS.includes('quarry-sales-lines')
    && mtools.LISTEN_LABEL['quarry-sales-lines'] === 'Sales Tracking lines', [registry.RECORDS_KINDS.includes('quarry-sales-lines'), mtools.LISTEN_LABEL['quarry-sales-lines']]);
  const tools = registry.ROW_TOOLS.filter(t => /^propose_quarry_sale_line/.test(t.name));
  ok('three tools, homed in Quarry; only the delete is red; the restore has no tool (an Undo only)', tools.length === 3
    && tools.every(t => t.home === 'quarry' && t.danger === (t.name === DEL)) && registry.DANGER.has('quarry.sale.delete')
    && !registry.ROW_TOOLS.some(t => t.kind === 'quarry.sale.restore'), tools.map(t => [t.name, t.home, t.danger]));
  ok('…the add tool takes up to ten lines; the change tool up to ten with all_matching', (registry.ROW_TOOLS.find(t => t.name === CREATE).schema().properties.lines || {}).maxItems === 10
    && QL && QL._test.MAX === 10);
  ok('…the delete kinds the intent gate knows hold the line\'s delete', intent.DELETE_KINDS.includes('quarry.sale.delete'));
  ok('no tool takes a rate of pay, a total or an amount', tools.every(t => !/rate|amount|total|net|tax|pay(?!ment)/i.test(flat(t.schema()))), tools.map(t => Object.keys(t.schema().properties)));
  const quarryHtml = fs.readFileSync(path.join(ROOT, 'quarry.html'), 'utf8');
  const listens = [];
  const re = /FCT_RECORDS_LISTENS = \(window\.FCT_RECORDS_LISTENS \|\| \[\]\)\.concat\(([^;]*)\);/g;
  let m;
  while ((m = re.exec(quarryHtml))) listens.push(...JSON.parse(m[1].replace(/'/g, '"')));
  ok('the Quarry page names quarry-sales-lines among the kinds it reads again', listens.includes('quarry-sales-lines'), listens);
}

// ── Who may ─────────────────────────────────────────────────────────────────

const MAY = ['L1', 'L2', 'L3', 'ADMIN', 'PLAT'];
const NOT = ['QS', 'IC'];
async function whoMay() {
  section('Who may: every Quarry level and a platform admin; a Quarry Sales-only login and an Intercompany login never');
  await seedAll();
  const asks = [
    [CREATE, { lines: [{ customer: 'Sample Customer A', product: 'Sample Quarry Product', tons: 22, price_per_ton: 14, pit: 'Sample Pit One' }] },
      'add a sales tracking line for Sample Customer A, 22 tons of Sample Quarry Product at 14 from Sample Pit One'],
    [EDIT, { date: '12/02', customer: 'Sample Customer A', set: { price_per_ton: 19 } }, 'change the price on the 12/02 sales tracking line for Sample Customer A to 19'],
    [DEL, { date: '12/02', customer: 'Sample Customer A' }, 'delete the 12/02 sales tracking line for Sample Customer A'],
  ];
  for (const [tool, input, message] of asks) {
    for (const who of MAY.concat(NOT)) {
      const r = await propose(who, tool, input, { message });
      if (MAY.includes(who)) ok(`${tool}: ${U[who].username} gets a card`, isCard(r), r.error || r.refused || (r.card && r.card.status));
      else ok(`${tool}: ${U[who].username} is refused before any card, nothing of the line named`, !isCard(r) && !/Sample Customer A|12\/02/.test(flat(r.error || r)), r);
      if (r.card) await cancel(who, r.card);
    }
  }
  // Each level's card shows every figure (there is no pay on a line).
  const r = await propose('L1', CREATE, asks[0][1], { message: asks[0][2] });
  ok('a level 1 sees the whole card: date, pit, customer, product, tons, price, net, tax, total, payment, recorded by',
    isCard(r) && ['date', 'pit', 'customer', 'product', 'tons', 'price', 'net', 'tax', 'total', 'payment', 'recorded_by'].every(k => rowOf(r.card, k)), r.card && rowsOf(r.card).map(x => x.key));
  if (r.card) await cancel('L1', r.card);
}

// ── The card and its figures ────────────────────────────────────────────────

async function cards() {
  section('A card shows every figure before Confirm, and lands as it shows');
  await seedAll();
  const message = `add a sales tracking line for Sample Customer A on 12/10, 22 tons of Sample Quarry Product at 14 from Sample Pit One, cash, recorded by Test Foreman One`;
  const p = await propose('L2', CREATE, { lines: [{ date: '12/10', customer: 'Sample Customer A', product: 'Sample Quarry Product', tons: 22, price_per_ton: 14,
    pit: 'Sample Pit One', payment: 'cash', recorded_by: 'Test Foreman One' }] }, { message });
  const f = k => (rowOf(p.card, k) || {}).after;
  ok('the card: Thu 12/10/2026, Sample Pit One, Sample Customer A, Sample Quarry Product, 22 t, $14.00 a ton',
    isCard(p) && /12\/10\/2026/.test(f('date')) && f('pit') === 'Sample Pit One' && f('customer') === 'Sample Customer A' && f('product') === 'Sample Quarry Product'
    && f('tons') === '22 t' && f('price') === '$14.00', p.error || (p.card && rowsOf(p.card)));
  ok('…net $308.00, tax $18.48 (6%, the customer\'s rate on the list), total due $326.48, Cash, recorded by Test Foreman One',
    isCard(p) && f('net') === '$308.00' && /^\$18\.48 \(6%\)$/.test(f('tax')) && f('total') === '$326.48' && f('payment') === 'Cash' && f('recorded_by') === 'Test Foreman One',
    p.card && rowsOf(p.card));
  ok('…a note says Mathis adds it for this login; no amber note on an ordinary line', isCard(p) && p.card.notes.some(n => n === 'Added by Mathis for ql.l2.') && !p.card.warnings.length,
    p.card && [p.card.notes, p.card.warnings]);
  statements.length = 0;
  const c = await confirm('L2', p.card);
  const id = resultOf(c).touched && resultOf(c).touched.ids && resultOf(c).touched.ids[0];
  const got = id ? await lineOf(id) : null;
  ok('confirmed: one write, the line on Sales Tracking as the card showed it (the ids of the lists, no made-up id prefix)', done(c) && writes() === 1 && got
    && same(bare(got), { id, date: '2026-12-10', locationId: 'loc-1', locationName: 'Sample Pit One', employeeId: 'emp-1', employeeName: 'Test Foreman One',
      customerId: 'cus-1', customerName: 'Sample Customer A', productId: 'prd-1', productName: 'Sample Quarry Product', tons: 22, payment: 'Cash', pricePerTon: 14 })
    && !/^(?:qss|tsq)-/.test(id), [statusOfC(c), writes(), got]);
  ok('…the page hears of it: touched names quarry-sales-lines in quarry, its id', same(resultOf(c).touched, { kind: 'quarry-sales-lines', divisions: ['quarry'], ids: [id] }), resultOf(c).touched);
  const m = id ? await mirror(id) : null;
  ok('…the mirror row follows', m && Number(m.tons) === 22 && Number(m.price_per_ton) === 14, m);
  const rec = await receiptOf(`mathis.${p.card.id}`);
  ok('…one receipt under the card\'s rid, by the confirming login', rec && rec.deleted_by === 'ql.l2' && rec.reason === 'applied', rec);

  section('A line with no date takes the office\'s today; no price leaves net "—"; a name off the lists asks');
  const p2 = await propose('L2', CREATE, { lines: [{ customer: 'Sample Customer B', product: 'Sample Quarry Stone', tons: 9 }] },
    { message: 'add a sales tracking line for Sample Customer B, 9 tons of Sample Quarry Stone' });
  const todayText = TODAY.split('-').map(Number);
  ok('no date: today; no price: blank, net, tax and total "—"; no recorded by', isCard(p2) && (rowOf(p2.card, 'date') || {}).after.endsWith(`${todayText[1]}/${todayText[2]}/${todayText[0]}`)
    && rowOf(p2.card, 'price').after === 'Blank' && rowOf(p2.card, 'net').after === '\u2014' && rowOf(p2.card, 'total').after === '\u2014'
    && rowOf(p2.card, 'recorded_by').after === 'Blank', p2.error || (p2.card && rowsOf(p2.card)));
  if (p2.card) await cancel('L2', p2.card);
  const p3 = await propose('L2', CREATE, { lines: [{ customer: 'Sample Customer Zed', product: 'Sample Quarry Stone', tons: 9, price_per_ton: 10 }] },
    { message: 'add a sales tracking line for Sample Customer Zed, 9 tons of Sample Quarry Stone at 10' });
  const needs = p3.card && p3.card.status === 'needs' ? p3.card.needs : null;
  const choices = needs ? needs.choices.map(x => x.label) : [];
  ok('a customer not on the list: a question with the closest list names and "as typed (no list tax rate)"', !isCard(p3) && needs
    && choices.includes('Sample Customer A') && choices.includes('Sample Customer Zed (as typed, no list tax rate)'), p3);
  const thread = p3.thread;
  const p4 = await propose('L2', CREATE, { lines: [{ customer: 'Sample Customer Zed (as typed, no list tax rate)', product: 'Sample Quarry Stone', tons: 9, price_per_ton: 10 }] },
    { message: 'Sample Customer Zed (as typed, no list tax rate)', thread });
  ok('…chosen as typed: the card keeps the name with no list id, and no tax (not on the customer list)', isCard(p4) && rowOf(p4.card, 'customer').after === 'Sample Customer Zed'
    && /not on the customer list/.test(rowOf(p4.card, 'tax').after) && rowOf(p4.card, 'total').after === '$90.00', p4.error || (p4.card && rowsOf(p4.card)));
  if (p4.card) await cancel('L2', p4.card);
  const p5 = await propose('L2', CREATE, { lines: [{ customer: 'Sample Customer Zed (as typed, no list tax rate)', product: 'Sample Quarry Stone', tons: 9 }] },
    { message: 'add a sales tracking line for Sample Customer Zed, 9 tons of Sample Quarry Stone' });
  ok('…but never as typed unless the user chose it', !isCard(p5), p5.card && rowsOf(p5.card));
  const p6 = await propose('L2', CREATE, { lines: [{ customer: 'Sample Customer A', product: 'Sample Quarry Stone', tons: 44 }] },
    { message: 'add a sales tracking line for Sample Customer A, 9 tons of Sample Quarry Stone' });
  ok('tons the user did not type: refused', !isCard(p6) && /own tons/.test(p6.error || ''), p6.error);

  section('Amber notes: more than a load, over $1,000 a ton, a line like one there, a locked month, a filed period');
  await lockMonth('fct_quarry_royalty_periods', '2026-12');
  await seedKey('fct_quarry_salestax_periods', { '2026-Q4': { lockedAt: '2027-01-01T00:00:00Z' } });
  const p7 = await propose('L2', CREATE, { lines: [
    { date: '12/02', customer: 'Sample Customer A', product: 'Sample Quarry Product', tons: 22, price_per_ton: 18.5 },
    { date: '12/09', customer: 'Sample Customer B', product: 'Sample Quarry Stone', tons: 250, price_per_ton: 1200 },
  ] }, { message: 'add two sales tracking lines: 12/02 Sample Customer A 22 tons of Sample Quarry Product at 18.50, and 12/09 Sample Customer B 250 tons of Sample Quarry Stone at 1200' });
  const w = isCard(p7) ? p7.card.warnings.join(' | ') : '';
  ok('a line like one already there (same day, customer, product, tons)', /already has a line like 12\/02 Sample Customer A/.test(w), w || p7.error);
  ok('…250 tons: more than one load; $1,200.00 a ton: over $1,000', /250 tons on .* more than one load \(200 t\)/.test(w) && /\$1,200\.00 a ton on .* more than \$1,000\.00/.test(w), w);
  ok('…December 2026\'s royalties are locked; Q4 2026\'s sales tax is marked filed', /Royalties for December 2026 are locked/.test(w) && /Sales tax for Q4 2026 is marked filed/.test(w), w);
  const e7 = isCard(p7) ? (p7.card.blocks.find(b => b.heading === 'Each line') || { rows: [] }).rows : [];
  ok('…both lines on the card, each with its own figures (RS-5: a short row each)', e7.length === 2 && / \u00b7 Net \$300,000\.00 \u00b7 no sales tax for this customer \u00b7 /.test(e7[1].after),
    p7.card && p7.card.blocks);
  if (p7.card) await cancel('L2', p7.card);
  await q('DELETE FROM app_data WHERE key = ANY($1::text[])', [[S('fct_quarry_royalty_periods'), S('fct_quarry_salestax_periods')]]);
}

// ── A re-date: the month it leaves and the one it goes to; Undo works them out again ──

async function redate() {
  section('A re-date names the locked month it leaves and the filed period it goes to; its Undo works them out again');
  await seedAll();
  await lockMonth('fct_quarry_royalty_periods', '2026-11');
  const p = await propose('L3', EDIT, { date: '12/02', customer: 'Sample Customer A', set: { date: '11/28' } },
    { message: 'move the 12/02 sales tracking line for Sample Customer A to 11/28' });
  ok('a re-date into a locked month: the card says November 2026\'s royalties are locked, and shows the date before and after',
    isCard(p) && p.card.warnings.some(x => /Royalties for November 2026 are locked/.test(x)) && /12\/2\/2026/.test(rowOf(p.card, 'date').before || '')
    && /11\/28\/2026/.test(rowOf(p.card, 'date').after), p.error || (p.card && [p.card.warnings, rowOf(p.card, 'date')]));
  const c = await confirm('L3', p.card);
  ok('…confirmed: the line on 11/28', done(c) && (await lineOf('o1')).date === '2026-11-28', statusOfC(c));
  await q('DELETE FROM app_data WHERE key = $1', [S('fct_quarry_royalty_periods')]);
  await seedKey('fct_quarry_salestax_periods', { '2026-12': { lockedAt: '2027-01-01T00:00:00Z' } });
  const u = await undo('L3', p.card);
  const uc = undoCard(u);
  ok('its Undo card, worked out now: November no longer locked; December 2026\'s sales tax now filed (the month it goes back to)',
    uc && uc.status === 'proposed' && !uc.warnings.some(x => /November/.test(x)) && uc.warnings.some(x => /Sales tax for December 2026 is marked filed/.test(x)),
    u.body && (u.body.error || (uc && uc.warnings)));
  const cu = uc ? await confirm('L3', uc) : null;
  ok('…confirmed: the line back on 12/02 as it was', done(cu) && same(bare(await lineOf('o1')), line('o1')), [statusOfC(cu), await lineOf('o1')]);
  await q('DELETE FROM app_data WHERE key = $1', [S('fct_quarry_salestax_periods')]);
}

// ── Stale, replay, interrupted ──────────────────────────────────────────────

async function stale() {
  section('A change on the page between the card and Confirm: the card is stale, nothing written (expect)');
  await seedAll();
  const p = await propose('L2', EDIT, { date: '12/02', customer: 'Sample Customer A', set: { tons: 24 } }, { message: 'change the tons on the 12/02 sales tracking line for Sample Customer A to 24' });
  let r = await pageOp('L3', { op: 'set', id: 'o1', fields: { pricePerTon: 21 } });
  ok('the page prices the line after the card was made', r.statusCode === 200 && r.body.ok, r.body);
  statements.length = 0;
  let c = await confirm('L2', p.card);
  ok('…Confirm: changed since, no write; the page\'s price kept', statusOfC(c) === 'stale' && writes() === 0 && (await lineOf('o1')).pricePerTon === 21 && (await lineOf('o1')).tons === 22,
    [statusOfC(c), resultOf(c).message, writes()]);

  section('A write between the preflight and the write: the endpoint\'s expect refuses it (409 Conflict), the card stale');
  await seedAll();
  const p2 = await propose('L2', EDIT, { date: '12/02', customer: 'Sample Customer A', set: { tons: 24 } }, { message: 'change the tons on the 12/02 sales tracking line for Sample Customer A to 24' });
  let raced = false;
  E.hooks._retryWait = () => Promise.resolve();
  E.hooks._beforeWrite = async info => {
    if (raced || info.key !== SK) return;
    raced = true;
    await pageOp('L3', { op: 'set', id: 'o1', fields: { pricePerTon: 30 } });
  };
  c = await confirm('L2', p2.card);
  E.hooks._beforeWrite = null;
  ok('…stale, the racing price kept, the tons not set', raced && statusOfC(c) === 'stale' && (await lineOf('o1')).pricePerTon === 30 && (await lineOf('o1')).tons === 22,
    [raced, statusOfC(c), resultOf(c).message, await lineOf('o1')]);

  section('A double confirm writes once; an interrupted confirm is found by its receipt');
  await seedAll();
  const p3 = await propose('L2', CREATE, { lines: [{ date: '12/11', customer: 'Sample Customer B', product: 'Sample Quarry Stone', tons: 7, price_per_ton: 11 }] },
    { message: 'add a sales tracking line for Sample Customer B on 12/11, 7 tons of Sample Quarry Stone at 11' });
  statements.length = 0;
  const [c1, c2] = await Promise.all([confirm('L2', p3.card), confirm('L2', p3.card)]);
  ok('two confirms at once: one write, one line', writes() === 1 && (await lines()).filter(x => x.date === '2026-12-11').length === 1 && [c1, c2].some(done), [statusOfC(c1), statusOfC(c2), writes()]);
  await seedAll();
  const p4 = await propose('L2', CREATE, { lines: [{ date: '12/11', customer: 'Sample Customer B', product: 'Sample Quarry Stone', tons: 7, price_per_ton: 11 }] },
    { message: 'add a sales tracking line for Sample Customer B on 12/11, 7 tons of Sample Quarry Stone at 11' });
  failAfter = /INSERT INTO record_tombstones[\s\S]*quarry_sale_req|WITH s AS \(/;
  c = await confirm('L2', p4.card);
  failAfter = null;
  const after1 = (await lines()).filter(x => x.date === '2026-12-11').length;
  const c3 = await confirm('L2', p4.card);
  ok('an answer lost after the write: confirmed again, the card done from its receipt, still one line', after1 === 1 && done(c3)
    && (await lines()).filter(x => x.date === '2026-12-11').length === 1, [statusOfC(c), statusOfC(c3), after1]);
}

// ── Ten lines, eleven, one refused among six ────────────────────────────────

const many = (n, day = 14) => Array.from({ length: n }, (_, i) => ({ date: `12/${day}`, customer: 'Sample Customer A', product: 'Sample Quarry Product', tons: i + 1, price_per_ton: 10 }));
const manyText = (n, day = 14) => `add these sales tracking lines for Sample Customer A on 12/${day}, Sample Quarry Product at 10: ${Array.from({ length: n }, (_, i) => `${i + 1} tons`).join(', ')}`;
async function multi() {
  section('Up to ten lines on one card, one request, all or none; eleven refused');
  await seedAll();
  const p = await propose('L1', CREATE, { lines: many(10) }, { message: manyText(10) });
  ok('ten lines: one card, one item, a short row each (RS-5)', isCard(p) && (p.card.blocks.find(b => b.heading === 'Each line') || { rows: [] }).rows.length === 10,
    p.error || (p.card && p.card.blocks.length));
  const items = isCard(p) ? await q('SELECT * FROM mathis_action_items WHERE action_id = $1', [p.card.id]) : [];
  ok('…one item, whose request is one call of ten add ops', items.length === 1 && items[0].request.call.body.ops.length === 10 && items[0].request.call.body.ops.every(o => o.op === 'add'), items.length);
  statements.length = 0;
  const c = await confirm('L1', p.card);
  ok('…confirmed: one write, ten lines', done(c) && writes() === 1 && (await lines()).filter(x => x.date === '2026-12-14').length === 10, [statusOfC(c), writes()]);
  ok('…Undo offered for the whole card', undoOffered(c), resultOf(c).undo);
  const p11 = await propose('L1', CREATE, { lines: many(11, 15) }, { message: manyText(11, 15) });
  ok('eleven lines: refused, no card', !isCard(p11) && /more than 10|up to 10/.test(p11.error || ''), p11.error);
  // The endpoint's own limit for a Mathis call (QE.MATHIS_MAX_LINES).
  const QE = require(path.join(ROOT, 'api/lib/quarry-entries.js'));
  ok('…the endpoint holds a Mathis call to ten lines too', QE.MATHIS_MAX_LINES === 10);

  section('Six lines, the fourth refused at its write: nothing written; confirmed again after the cause is gone, six once; a lost answer, six not twelve');
  await seedAll();
  const p6 = await propose('L2', CREATE, { lines: many(6, 16) }, { message: manyText(6, 16) });
  const ids = isCard(p6) ? (await q('SELECT request FROM mathis_action_items WHERE action_id = $1', [p6.card.id]))[0].request.lines.map(l => l.id) : [];
  // A deleted line with the fourth line's id: the endpoint refuses that add (WAS_REMOVED).
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, snapshot, deleted_by, reason, via)
           VALUES ($1, 'quarry_sale', $2, $3, $4::jsonb, 'ql.l3', 'deleted', 'page')`, [CO, SK, ids[3], JSON.stringify(line(ids[3]))]);
  statements.length = 0;
  let c6 = await confirm('L2', p6.card);
  ok('…refused with the endpoint\'s words, naming line 4 of 6: no write, no line', !done(c6) && writes() === 0 && (await lines()).filter(x => x.date === '2026-12-16').length === 0
    && /line 4 of 6/.test(flat(c6.body)), [statusOfC(c6), resultOf(c6).message || c6.body.error]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND record_id = $3', [CO, 'quarry_sale', ids[3]]);
  const p6b = await propose('L2', CREATE, { lines: many(6, 16) }, { message: manyText(6, 16) });
  failAfter = /WITH s AS \(/;
  c6 = await confirm('L2', p6b.card);
  failAfter = null;
  const n1 = (await lines()).filter(x => x.date === '2026-12-16').length;
  const c6b = await confirm('L2', p6b.card);
  ok('…a new card: six lines, once; its answer lost and confirmed again: still six', n1 === 6 && done(c6b) && (await lines()).filter(x => x.date === '2026-12-16').length === 6,
    [statusOfC(c6), statusOfC(c6b), n1]);

  section('A card of several lines changed: one request; its Undo refused when one line changed since');
  await seedAll();
  await seedKey(SK, BASE().concat([line('m1', { date: '2026-12-08' }), line('m2', { date: '2026-12-08', tons: 30 }), line('m3', { date: '2026-12-08', tons: 31 })]));
  const pe = await propose('L2', EDIT, { date: '12/08', customer: 'Sample Customer A', all_matching: true, set: { price_per_ton: 16 } },
    { message: 'change the price on all of the 12/08 sales tracking lines for Sample Customer A to 16' });
  ok('all three 12/08 lines on one card', isCard(pe) && (pe.card.blocks.find(b => b.heading === 'Each line') || { rows: [] }).rows.length === 3, pe.error || (pe.card && pe.card.blocks.length));
  statements.length = 0;
  const ce = await confirm('L2', pe.card);
  ok('…confirmed: one write, all three at $16', done(ce) && writes() === 1 && (await lines()).filter(x => /^m/.test(x.id)).every(x => x.pricePerTon === 16), [statusOfC(ce), writes()]);
  const r = await pageOp('L3', { op: 'set', id: 'm2', fields: { tons: 33 } });
  const ue = await undo('L2', pe.card);
  ok('…one line changed on the page since: Undo refused, nothing put back', r.body.ok && !undoCard(ue) && (await lines()).filter(x => /^m/.test(x.id)).every(x => x.pricePerTon === 16),
    ue.body && (ue.body.error || statusOfC(ue)));
}

// ── Undo ────────────────────────────────────────────────────────────────────

async function undos() {
  section('Undo of an add deletes the lines (typed), of a change sets them back, of a delete restores the line; 24 hours only');
  await seedAll();
  const p = await propose('L2', CREATE, { lines: many(3, 18) }, { message: manyText(3, 18) });
  const c = await confirm('L2', p.card);
  const u = await undo('L2', p.card);
  const uc = undoCard(u);
  ok('the Undo of three added lines: a red card that deletes them, "3 lines" typed', uc && uc.kind === 'quarry.sale.delete' && uc.confirm && uc.confirm.typed === '3 lines',
    u.body && (u.body.error || (uc && uc.confirm)));
  let cu = uc ? await confirm('L2', uc, { confirmText: 'wrong' }) : null;
  ok('…the wrong typed text: refused, nothing deleted', !done(cu) && (await lines()).filter(x => x.date === '2026-12-18').length === 3, statusOfC(cu));
  cu = uc ? await confirm('L2', uc, { confirmText: '3 lines' }) : null;
  ok('…typed: all three gone at once, each tombstoned through Mathis by this login', done(cu) && (await lines()).filter(x => x.date === '2026-12-18').length === 0, statusOfC(cu));

  await seedAll();
  const pd = await propose('L2', DEL, { date: '12/02', customer: 'Sample Customer A' }, { message: 'delete the 12/02 sales tracking line for Sample Customer A' });
  ok('a delete: red, the typed name "12/02 Sample Customer A 22 t"', isCard(pd) && pd.card.danger && pd.card.confirm.typed === '12/02 Sample Customer A 22 t', pd.error || (pd.card && pd.card.confirm));
  let cd = await confirm('L2', pd.card, { confirmText: '12/02 Sample Customer A' });
  ok('…a wrong name: refused, the line kept', !done(cd) && Boolean(await lineOf('o1')), statusOfC(cd));
  cd = await confirm('L2', pd.card, { confirmText: '12/02 Sample Customer A 22 t' });
  const t = await tombOf('o1');
  ok('…typed: the line gone, its tombstone through Mathis by this login, the line as it was', done(cd) && !(await lineOf('o1')) && t && t.via === 'mathis'
    && t.deleted_by === 'ql.l2' && t.reason === 'deleted' && same(bare(t.snapshot), line('o1')), [statusOfC(cd), t]);
  ok('…the mirror row gone too', !(await mirror('o1')));
  // An old tab's whole save after the delete (it still holds the line): refused with the reload words, the line stays gone.
  const old = await oldTabSave('L3', BASE());
  ok('an old tab\'s whole save after the card: 409 with the page\'s reload words; the line not brought back by it', old.statusCode === 409
    && /This page is out of date, so the change was not saved\. Reload the page, then make the change again\./.test(flat(old.body)) && !(await lineOf('o1')), [old.statusCode, old.body]);
  const ud = await undo('L2', pd.card);
  const udc = undoCard(ud);
  ok('the Undo of the delete: a card that puts the line back', udc && udc.kind === 'quarry.sale.restore', ud.body && ud.body.error);
  const cud = udc ? await confirm('L2', udc) : null;
  ok('…confirmed: the line back exactly as deleted, the tombstone gone', done(cud) && same(bare(await lineOf('o1')), line('o1')) && !(await tombOf('o1')), statusOfC(cud));

  await seedAll();
  const pd2 = await propose('L2', DEL, { date: '12/02', customer: 'Sample Customer A' }, { message: 'delete the 12/02 sales tracking line for Sample Customer A' });
  const cd2 = await confirm('L2', pd2.card, { confirmText: '12/02 Sample Customer A 22 t' });
  await age(cd2.body.card, 25);
  const ud2 = await undo('L2', pd2.card);
  ok('after 24 hours: no Undo', !undoCard(ud2), ud2.body && (ud2.body.error || statusOfC(ud2)));
  await seedAll();
  const pd3 = await propose('L2', DEL, { date: '12/02', customer: 'Sample Customer A' }, { message: 'delete the 12/02 sales tracking line for Sample Customer A' });
  const cd3 = await confirm('L2', pd3.card, { confirmText: '12/02 Sample Customer A 22 t' });
  // Put back and deleted again on the page: the tombstone is no longer the card's.
  let r = await pageOp('L2', { op: 'restore', id: 'o1' });
  r = await pageOp('L2', { op: 'remove', id: 'o1' });
  const ud3 = await undo('L2', pd3.card);
  ok('put back and deleted again on the page: this card\'s Undo withdrawn', r.body && r.body.ok && !undoCard(ud3), [r.body, ud3.body && (ud3.body.error || statusOfC(ud3))]);

  section('The undo of a change sets back what the line read, from the endpoint\'s own note');
  await seedAll();
  const pe = await propose('L2', EDIT, { date: '12/02', customer: 'Sample Customer A', set: { tons: 25, payment: 'credit' } },
    { message: 'change the 12/02 sales tracking line for Sample Customer A to 25 tons, on credit' });
  const ce = await confirm('L2', pe.card);
  ok('changed: 25 t, Credit', done(ce) && (await lineOf('o1')).tons === 25 && (await lineOf('o1')).payment === 'Credit', statusOfC(ce));
  const ue = await undo('L2', pe.card);
  const uec = undoCard(ue);
  const cue = uec ? await confirm('L2', uec) : null;
  ok('…its Undo: 22 t and Cash again, the rest untouched', done(cue) && same(bare(await lineOf('o1')), line('o1')), [statusOfC(cue), await lineOf('o1')]);
}

// ── A scale-house sale and a payroll line ───────────────────────────────────

async function fromElsewhere() {
  section('A scale-house sale: its Price / Ton by the line\'s op; its other cells through the office\'s correction (PR 686)');
  await seedAll();
  let p = await propose('L2', EDIT, { date: '12/05', customer: 'Sample Customer B', set: { price_per_ton: 12.5 } }, { message: 'change the price on the 12/05 sales tracking line for Sample Customer B to 12.50' });
  let items = isCard(p) ? await q('SELECT request FROM mathis_action_items WHERE action_id = $1', [p.card.id]) : [];
  ok('its price: the line\'s own set op (no correction)', isCard(p) && items[0].request.call.handler === 'data/[key]', p.error || (items[0] && items[0].request.call));
  let c = await confirm('L2', p.card);
  ok('…confirmed: $12.50 on the line', done(c) && (await lineOf(QSS())).pricePerTon === 12.5, statusOfC(c));

  p = await propose('L2', EDIT, { date: '12/05', customer: 'Sample Customer B', set: { tons: 18, customer: 'Sample Customer A' } },
    { message: 'change the 12/05 sales tracking line for Sample Customer B to 18 tons for Sample Customer A' });
  items = isCard(p) ? await q('SELECT request FROM mathis_action_items WHERE action_id = $1', [p.card.id]) : [];
  ok('its other cells: one card through the office\'s correction, form keys only', isCard(p) && items[0].request.call.handler === 'quarry-sales-submissions'
    && items[0].request.call.query.action === 'correct' && same(items[0].request.call.body.set, { tons: 18, customer_id: 'cus-1', customer_name: 'Sample Customer A' })
    && p.card.notes.some(n => /scale house sees/.test(n)), p.error || (items[0] && items[0].request.call));
  c = await confirm('L2', p.card);
  let row = await lineOf(QSS()), s = await subOf(SUB), m = await mirror(QSS());
  ok('…confirmed: the line at 18 t for Sample Customer A, its office price kept', done(c) && row.tons === 18 && row.customerName === 'Sample Customer A' && row.pricePerTon === 12.5,
    [statusOfC(c), resultOf(c).message, row]);
  ok('…the submitter\'s list says the same (the correction\'s mirror), and the Sales mirror row', s.customer_name === 'Sample Customer A' && Number(s.tons) === 18
    && m && m.customer_name === 'Sample Customer A', [s, m]);
  const u = await undo('L2', p.card);
  const uc = undoCard(u);
  const cu = uc ? await confirm('L2', uc) : null;
  row = await lineOf(QSS()); s = await subOf(SUB);
  ok('…its Undo through the correction too: 20 t for Sample Customer B again, on both lists', done(cu) && row.tons === 20 && row.customerName === 'Sample Customer B'
    && Number(s.tons) === 20 && s.customer_name === 'Sample Customer B', [statusOfC(cu), u.body && u.body.error, row]);

  section('The correction on the row as the card read it: a change between the card and Confirm refuses it (409), nothing written');
  p = await propose('L2', EDIT, { date: '12/05', customer: 'Sample Customer B', set: { tons: 19 } }, { message: 'change the tons on the 12/05 sales tracking line for Sample Customer B to 19' });
  E.hooks._beforeWrite = null;
  let raced = false;
  const rowsBefore = await lines();
  // The page prices it between the preflight and the correction's write.
  E.hooks._retryWait = () => Promise.resolve();
  E.hooks._beforeWrite = async info => {
    if (raced || info.key !== SK) return;
    raced = true;
    await pageOp('L3', { op: 'set', id: QSS(), fields: { pricePerTon: 13 } });
  };
  c = await confirm('L2', p.card);
  E.hooks._beforeWrite = null;
  row = await lineOf(QSS()); s = await subOf(SUB);
  ok('…changed since: stale, tons 20 on both lists, the racing price kept', statusOfC(c) === 'stale' && row.tons === 20 && row.pricePerTon === 13 && Number(s.tons) === 20,
    [statusOfC(c), resultOf(c).message, row.tons, row.pricePerTon, rowsBefore.length]);
  // The knob on its own: an own property only, never the body.
  let r = await quiet(() => call(subH, 'POST', `/api/quarry-sales-submissions?action=correct&id=${SUB}`, { set: { tons: 21 }, mathis: { expectRow: { id: 'x' } }, expectRow: { id: 'x' } }, 'L3'));
  ok('a page\'s correction naming an expected row in its body: the knob is not read from a body (corrected as before, no row in the answer)',
    r.statusCode === 200 && r.body.ok && !('row' in r.body) && (await lineOf(QSS())).tons === 21, [r.statusCode, r.body]);

  section('A price and other cells of a scale-house sale on one card, or with other lines: refused; a clear of its cell refused; its delete is the page\'s');
  p = await propose('L2', EDIT, { date: '12/05', customer: 'Sample Customer B', set: { tons: 18, price_per_ton: 11 } }, { message: 'change the 12/05 sales tracking line for Sample Customer B to 18 tons at 11' });
  ok('price and tons on one card: refused, ask for two', !isCard(p) && /two changes/.test(p.refused || p.error || ''), p);
  p = await propose('L2', EDIT, { date: '12/05', customer: 'Sample Customer B', clear: ['product'] }, { message: 'clear the product on the 12/05 sales tracking line for Sample Customer B' });
  ok('a cell cleared: refused with the correction\'s words', !isCard(p) && /Product can't be left blank on a submitted sale\./.test(p.refused || p.error || ''), p);
  p = await propose('L2', DEL, { date: '12/05', customer: 'Sample Customer B' }, { message: 'delete the 12/05 sales tracking line for Sample Customer B' });
  ok('its delete: refused, with the \u2715 on the page', !isCard(p) && /\u2715 on the Sales Tracking tab/.test(p.refused || p.error || ''), p);
  r = await correctCall('QS', SUB, { tons: 9 });
  ok('the correction itself stays the office\'s: a Quarry Sales-only login is refused (403)', r.statusCode === 403, r.body);

  section('A payroll line: changed in Payroll');
  p = await propose('L2', EDIT, { date: '12/04', customer: 'Sample Customer A', set: { tons: 6 } }, { message: 'change the tons on the 12/04 sales tracking line for Sample Customer A to 6' });
  ok('refused with the endpoint\'s words', !isCard(p) && /This row comes from Payroll: change it there\./.test(p.refused || p.error || ''), p);
  p = await propose('L2', DEL, { date: '12/04', customer: 'Sample Customer A' }, { message: 'delete the 12/04 sales tracking line for Sample Customer A' });
  ok('…its delete too', !isCard(p) && /Payroll/.test(p.refused || p.error || ''), p);
}

// ── Tombstones, companies ───────────────────────────────────────────────────

async function tombstones() {
  section('Tombstones: a deleted line\'s id is never added again; a delete\'s Undo only while the tombstone is its own');
  await seedAll();
  const pd = await propose('L2', DEL, { date: '12/03', customer: 'Sample Customer B' }, { message: 'delete the 12/03 sales tracking line for Sample Customer B' });
  const cd = await confirm('L2', pd.card, { confirmText: '12/03 Sample Customer B 12 t' });
  const t = await tombOf('o2');
  ok('deleted: a tombstone with the line, via mathis', done(cd) && t && t.via === 'mathis' && same(bare(t.snapshot), BASE()[1]), [statusOfC(cd), t]);
  const r = await pageOp('L2', { op: 'add', id: 'o2', row: bare(BASE()[1]) });
  ok('…an add of its id from the page: refused (it was removed)', r.statusCode >= 400 && !(await lineOf('o2')), [r.statusCode, r.body]);
  // Another login's restore of it on the page, then deleted again by them: the card's tombstone is gone.
  const other = await propose('L3', DEL, { date: '12/02', customer: 'Sample Customer A' }, { message: 'delete the 12/02 sales tracking line for Sample Customer A' });
  const co = await confirm('L3', other.card, { confirmText: '12/02 Sample Customer A 22 t' });
  const uo = await undo('L2', other.card);
  ok('another login cannot undo the card (not theirs)', !undoCard(uo), uo.body && (uo.body.error || statusOfC(uo)));

  section('Two companies, the same username: each card on its own company\'s lines');
  await seedAll();
  await seedAll(CO2);
  const p2 = await propose('TWIN', EDIT, { date: '12/02', customer: 'Sample Customer A', set: { tons: 40 } }, { message: 'change the tons on the 12/02 sales tracking line for Sample Customer A to 40' });
  const c2 = await confirm('TWIN', p2.card);
  ok('company two\'s level 3 (same username as company one\'s): its own line changed, company one\'s untouched', done(c2) && (await lineOf('o1', CO2)).tons === 40
    && (await lineOf('o1', CO)).tons === 22, [statusOfC(c2), await lineOf('o1', CO2)]);
  const x = await confirm('L3', p2.card);
  ok('…company one\'s login cannot confirm company two\'s card', !done(x) || x.statusCode >= 400, statusOfC(x));
}

// ── Which turns offer the tools ─────────────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
async function ask(who, body) {
  sent.length = 0; callIndex = 0;
  return quiet(() => call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), who));
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const MINE = /^propose_quarry_sale_line/;
async function chat() {
  section('The chat turn offers these tools to their phrases, at their levels, and stays shut on questions');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const cases = [
    ['add a sales tracking line for Sample Customer A, 22 tons of Sample Quarry Product at 14', 'L1', [CREATE, EDIT], [DEL]],
    ['change the price on the sales tracking line for Sample Customer A to 14', 'L2', [EDIT], [DEL]],
    ['change the price on Tuesday\'s sale to Sample Customer A to $14 a ton', 'L3', [EDIT], [DEL]],
    ['change the tons on Sample Customer A\'s sale to 22', 'ADMIN', [EDIT], [DEL]],
    ['fix the scale ticket for Sample Customer A', 'L2', [EDIT], [DEL]],
    ['delete the 12/02 sales tracking line', 'L2', [DEL], []],
    ['delete the scale house submission for Sample Customer A from 12/02', 'PLAT', [DEL], []],
    ['remove the 12/02 line for Sample Customer A from sales tracking', 'L1', [DEL], []],
    // Not at these logins.
    ['add a sales tracking line for Sample Customer A, 22 tons of Sample Quarry Product at 14', 'QS', [], null],
    ['delete the 12/02 sales tracking line', 'IC', [], null],
    // Questions: none.
    ['what was Sample Customer A\'s sale on Tuesday?', 'L2', [], null],
    ['what is on sales tracking for Tuesday?', 'L2', [], null],
    ['how many tons did Sample Customer A buy in December?', 'L2', [], null],
    // Daily Tracking and Crushing are still the page's.
    ['delete the crushing line from Monday', 'L2', [], null],
    ['add a daily tracking line for Test Foreman One, 8 hours on the loader', 'L2', [], null],
  ];
  for (const [message, who, want, unwanted] of cases) {
    await ask(who, { message, renders: CONSOLE, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => MINE.test(n));
    const label = `${U[who].username} "${message}"`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.join(', ')}${unwanted.length ? ', not ' + unwanted.join(', ') : ''}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  await ask('L2', { message: 'change the price on the sales tracking line for Sample Customer A to 14', renders: CONSOLE, listens: ['equipment-hours'], turnId: turnId() });
  ok('a panel on a page that does not read Sales Tracking lines again: none', !offered().some(n => MINE.test(n)), offered());
  await ask('L2', { message: 'change the price on the sales tracking line for Sample Customer A to 14', renders: CONSOLE, listens: ['equipment-hours', 'quarry-sales-lines'], turnId: turnId() });
  ok('…the Quarry page (it reads them again): offered', offered().includes(EDIT), offered());
  const sys = sent[0] && Array.isArray(sent[0].system) ? sent[0].system.map(x => x && x.text).join('\n') : String((sent[0] && sent[0].system) || '');
  ok('the model is told a division\'s sales tracking lines take a card (up to ten, a delete one at a time), and names no division',
    /to a division's sales tracking lines \(add or change up to ten lines on one card, or delete one/.test(sys) && !/\bQuarry\b/.test(sys.slice(sys.indexOf('CHANGES'), sys.indexOf('CHANGES') + 6000)));
}

// ── Money as the page shows it (F2, RS-2) ──────────────────────────────────

/** The page's own money functions (quarry.html), lifted and run over the test's lists. */
function pageMoney(lists) {
  const vm = require('vm');
  const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));
  const html = fs.readFileSync(path.join(ROOT, 'quarry.html'), 'utf8');
  const src = ['parseTaxRate', 'rowTotal', 'rowTaxRate', 'rowSalesTax', 'formatMoney'].map(n => requireFn(html, n, 'quarry.html')).join('\n');
  const ctx = { quarryLists: lists };
  vm.createContext(ctx);
  vm.runInContext(`${src}\nthis.F = { rowTotal, rowTaxRate, rowSalesTax, formatMoney };`, ctx);
  const F = ctx.F;
  // A line's money cells as the page draws them (renderSales).
  return row => {
    const net = F.rowTotal(row), rate = F.rowTaxRate(row), tax = rate ? net * rate / 100 : 0;
    return { price: F.formatMoney(Number(row.pricePerTon)), net: F.formatMoney(net), tax: rate ? F.formatMoney(tax) : '\u2014', total: F.formatMoney(net + tax) };
  };
}
const cardMoney = (card, i = 0, side = 'after') => {
  const v = k => { const r = rowOf(card, k, i); return r ? String(r[side] === undefined ? r.after : r[side]) : null; };
  return { price: v('price'), net: v('net'), tax: (v('tax') || '').replace(/ \(.*\)$/, ''), total: v('total') };
};
async function money() {
  section('The card\'s money reads as the page\'s cells for the same line, to the cent (F2, RS-2)');
  await seedAll();
  const page = pageMoney(LISTS);
  // Lines where rounding the raw double (toFixed) and the page's toLocaleString part by a cent, and one where they agree.
  const cases = [[1, 14.75], [2.5, 18.5], [3, 10.25], [22, 18.5], [10.02, 14.25]];
  for (const [tons, price] of cases) {
    const message = `add a sales tracking line for Sample Customer A on 12/10, ${tons} tons of Sample Quarry Product at ${price} from Sample Pit One`;
    const p = await propose('L2', CREATE, { lines: [{ date: '12/10', customer: 'Sample Customer A', product: 'Sample Quarry Product', tons, price_per_ton: price, pit: 'Sample Pit One' }] }, { message });
    const want = page({ customerId: 'cus-1', customerName: 'Sample Customer A', tons, pricePerTon: price });
    const got = isCard(p) ? cardMoney(p.card) : null;
    ok(`${tons} t at $${price} for Sample Customer A (6%): the card's Price / Ton, Net, Sales tax and Total due are the page's ${JSON.stringify(want)}`,
      got && same(got, want), p.error || got);
    if (p.card) await cancel('L2', p.card);
  }
  // A change of the payment alone on a stored line of 10.06 t at $12.50: its money as the page shows it.
  await seedKey(SK, BASE().concat([line('k1', { date: '2026-10-07', tons: 10.06, pricePerTon: 12.5 })]));
  const pe = await propose('L2', EDIT, { date: '10/07', customer: 'Sample Customer A', set: { payment: 'credit' } },
    { message: 'change the 10/07 sales tracking line for Sample Customer A to credit' });
  const want = page(line('k1', { tons: 10.06, pricePerTon: 12.5 }));
  ok('a change of the payment on 10.06 t at $12.50 (6%): the card\'s money is the page\'s ($7.55 sales tax, $133.30 total due)',
    isCard(pe) && same(cardMoney(pe.card), want) && want.tax === '$7.55' && want.total === '$133.30', pe.error || (pe.card && [cardMoney(pe.card), want]));
  if (pe.card) await cancel('L2', pe.card);
}

// ── A change sends only what the user named (F3) ───────────────────────────

const requestOf = async card => {
  const r = await q('SELECT request FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [card.id]);
  return r[0] && r[0].request;
};
async function onlyNamed() {
  section('A change sends only the fields the user named, on a line whose stored date and customer the card reads tidied; its Undo puts back what it changed (F3)');
  await seedAll();
  const base = BASE();
  base[0] = Object.assign({}, base[0], { date: '12/2/2026', customerName: 'Sample Customer A ' });
  await seedKey(SK, base);
  const before = await lineOf('o1');
  const p = await propose('L3', EDIT, { customer: 'Sample Customer A', tons: 22, set: { tons: 23 } },
    { message: 'change the Sample Customer A sales tracking line of 22 tons to 23 tons' });
  const req = isCard(p) ? await requestOf(p.card) : null;
  const op = req && req.call && req.call.body && req.call.body.ops && req.call.body.ops[0];
  ok('the card\'s set names tons alone (not the date the card cannot read, nor the customer\'s trailing space)', op && same(op.fields, { tons: 23 }),
    p.error || (op ? op.fields : req));
  ok('…the card says Tons alone changes, and its title names no empty day', isCard(p) && p.card.summary === 'Tons' && !/\u00b7\s*$/.test(p.card.title),
    p.card && [p.card.summary, p.card.title]);
  const c = isCard(p) ? await confirm('L3', p.card) : null;
  const after = await lineOf('o1');
  ok('…confirmed: tons 23, the date and the customer as stored', done(c) && after && Number(after.tons) === 23 && after.date === before.date
    && after.customerName === before.customerName, [statusOfC(c), after && bare(after)]);
  const u = c ? await undo('L3', p.card) : null;
  const uc = undoCard(u);
  const ureq = uc ? await requestOf(uc) : null;
  const uop = ureq && ureq.call && ureq.call.body && ureq.call.body.ops && ureq.call.body.ops[0];
  ok('…its Undo sets tons back alone', uop && same(uop.fields, { tons: 22 }), u && u.body && (u.body.error || (uop ? uop.fields : ureq)));
  const cu = uc ? await confirm('L3', uc) : null;
  const back = await lineOf('o1');
  ok('…confirmed: the line reads exactly as it did before the card', done(cu) && back && same(bare(back), bare(before)), [statusOfC(cu), back && bare(back)]);

  // A name the user did set, on a line with a stray space: its Undo puts the stored spelling back.
  const p2 = await propose('L3', EDIT, { customer: 'Sample Customer A', tons: 22, set: { customer: 'Sample Customer B' } },
    { message: 'change the Sample Customer A sales tracking line of 22 tons to Sample Customer B' });
  const req2 = isCard(p2) ? await requestOf(p2.card) : null;
  const op2 = req2 && req2.call && req2.call.body && req2.call.body.ops && req2.call.body.ops[0];
  ok('a change of the customer names the customer\'s id and name alone', op2 && same(op2.fields, { customerId: 'cus-2', customerName: 'Sample Customer B' }), p2.error || (op2 && op2.fields));
  const c2 = isCard(p2) ? await confirm('L3', p2.card) : null;
  const uc2 = c2 ? undoCard(await undo('L3', p2.card)) : null;
  const cu2 = uc2 ? await confirm('L3', uc2) : null;
  const back2 = await lineOf('o1');
  ok('…its Undo puts back the customer as it was stored, space and all; the date untouched', done(c2) && done(cu2) && back2 && same(bare(back2), bare(before)),
    [statusOfC(c2), statusOfC(cu2), back2 && bare(back2)]);
}

// ── A card of several lines: shared fields once, a short row a line, totals (RS-5) ──

const blockOf = (card, re) => (card.blocks || []).find(b => re.test(b.heading || '')) || null;
const rowIn = (bl, key) => (bl && bl.rows || []).find(r => r.key === key) || null;
async function compact() {
  section('A card of several lines shows what they share once, one short row a line and the totals (RS-5)');
  await seedAll();
  const p = await propose('L1', CREATE, { lines: many(10) }, { message: manyText(10) });
  const shared = isCard(p) ? blockOf(p.card, /^All 10 lines/) : null;
  const each = isCard(p) ? blockOf(p.card, /^Each line/) : null;
  const tot = isCard(p) ? blockOf(p.card, /^Totals/) : null;
  ok('ten lines: the fields all ten share once (date, customer, product, price, the 6% rate), in one block', shared
    && /12\/14\/2026/.test((rowIn(shared, 'date') || {}).after) && (rowIn(shared, 'customer') || {}).after === 'Sample Customer A'
    && (rowIn(shared, 'product') || {}).after === 'Sample Quarry Product' && (rowIn(shared, 'price') || {}).after === '$10.00'
    && /^6% of the net/.test((rowIn(shared, 'tax') || {}).after) && new Set(shared.rows.map(r => r.key)).size === shared.rows.length,
    p.error || (p.card && p.card.blocks));
  ok('…one short row a line, in order: its tons, net, sales tax and total due', each && each.rows.length === 10 && each.rows.every(r => r.key === 'line')
    && each.rows[0].label === 'Line 1' && each.rows[0].after === '1 t \u00b7 Net $10.00 \u00b7 Sales tax $0.60 \u00b7 Total due $10.60'
    && each.rows[9].after === '10 t \u00b7 Net $100.00 \u00b7 Sales tax $6.00 \u00b7 Total due $106.00', each && each.rows);
  ok('…totals of the ten: 55 t, net $550.00, sales tax $33.00, total due $583.00', tot && (rowIn(tot, 'sum_tons') || {}).after === '55 t'
    && (rowIn(tot, 'sum_net') || {}).after === '$550.00' && (rowIn(tot, 'sum_tax') || {}).after === '$33.00' && (rowIn(tot, 'sum_total') || {}).after === '$583.00',
    tot && tot.rows);
  ok('…the whole card is at most 25 rows (it was 110), and its summary is short with the total due', isCard(p) && rowsOf(p.card).length <= 25
    && p.card.summary === '10 lines \u00b7 55 t \u00b7 Total due $583.00', p.card && [rowsOf(p.card).length, p.card.summary]);
  const c = isCard(p) ? await confirm('L1', p.card) : null;
  ok('…confirmed: the ten lines stored as before', done(c) && (await lines()).filter(x => x.date === '2026-12-14').length === 10, statusOfC(c));
  const uc = c ? undoCard(await undo('L1', p.card)) : null;
  const ushared = uc ? blockOf(uc, /^All 10 lines/) : null;
  ok('…its Undo card (a delete of the ten) is compact too: Status once, ten short rows, the totals', uc && rowIn(ushared, 'status')
    && (blockOf(uc, /^Each line/) || { rows: [] }).rows.length === 10 && rowsOf(uc).filter(r => r.key === 'status').length === 1 && blockOf(uc, /^Totals/),
    uc && uc.blocks);
  if (uc) await cancel('L1', uc);

  // A change of three lines: what changes on all of them once, each line's figures before and after, the totals before and after.
  await seedKey(SK, BASE().concat([line('m1', { date: '2026-12-08' }), line('m2', { date: '2026-12-08', tons: 30 }), line('m3', { date: '2026-12-08', tons: 31 })]));
  const pe = await propose('L2', EDIT, { date: '12/08', customer: 'Sample Customer A', all_matching: true, set: { price_per_ton: 16 } },
    { message: 'change the price on all of the 12/08 sales tracking lines for Sample Customer A to 16' });
  const es = isCard(pe) ? blockOf(pe.card, /^All 3 lines/) : null;
  const ee = isCard(pe) ? blockOf(pe.card, /^Each line/) : null;
  const et = isCard(pe) ? blockOf(pe.card, /^Totals/) : null;
  ok('a change of three lines: Price / Ton $18.50 to $16.00 once', es && same(rowIn(es, 'price'), { key: 'price', label: 'Price / Ton', after: '$16.00', before: '$18.50' }),
    pe.error || (pe.card && pe.card.blocks));
  ok('…each line\'s figures before and after (22 t: net $407.00 to $352.00)', ee && ee.rows.length === 3
    && ee.rows[0].before === '22 t \u00b7 Net $407.00 \u00b7 Sales tax $24.42 \u00b7 Total due $431.42'
    && ee.rows[0].after === '22 t \u00b7 Net $352.00 \u00b7 Sales tax $21.12 \u00b7 Total due $373.12', ee && ee.rows);
  ok('…the totals before and after (83 t; total due $1,627.63 to $1,407.68)', et && (rowIn(et, 'sum_tons') || {}).after === '83 t' && !('before' in (rowIn(et, 'sum_tons') || {}))
    && same(rowIn(et, 'sum_total'), { key: 'sum_total', label: 'Total due', after: '$1,407.68', before: '$1,627.63' }), et && et.rows);
  if (pe.card) await cancel('L2', pe.card);

  // Two lines that share little: each row names what is its own.
  await seedAll();
  const p2 = await propose('L2', CREATE, { lines: [
    { date: '12/10', customer: 'Sample Customer A', product: 'Sample Quarry Product', tons: 22, price_per_ton: 14, pit: 'Sample Pit One', payment: 'cash' },
    { date: '12/10', customer: 'Sample Customer B', product: 'Sample Quarry Stone', tons: 250, price_per_ton: 9, pit: 'Sample Pit One', payment: 'cash' },
  ] }, { message: 'add two sales tracking lines on 12/10 from Sample Pit One, cash: Sample Customer A 22 tons of Sample Quarry Product at 14, and Sample Customer B 250 tons of Sample Quarry Stone at 9' });
  const e2 = isCard(p2) ? blockOf(p2.card, /^Each line/) : null;
  ok('two lines with their own customer, product, price and tax: each row names them', e2 && e2.rows.length === 2
    && e2.rows[0].after === 'Sample Customer A \u00b7 Sample Quarry Product \u00b7 $14.00 a ton \u00b7 22 t \u00b7 Net $308.00 \u00b7 Sales tax $18.48 (6%) \u00b7 Total due $326.48'
    && e2.rows[1].after === 'Sample Customer B \u00b7 Sample Quarry Stone \u00b7 $9.00 a ton \u00b7 250 t \u00b7 Net $2,250.00 \u00b7 no sales tax for this customer \u00b7 Total due $2,250.00'
    && /12\/10\/2026/.test((rowIn(blockOf(p2.card, /^All 2 lines/), 'date') || {}).after), p2.error || (p2.card && p2.card.blocks));
  if (p2.card) await cancel('L2', p2.card);
}

// ── The dataset ─────────────────────────────────────────────────────────────

async function dataset() {
  section('quarry_sales gives what a card needs to name one line: its id, version and source (at every level that reads it)');
  await seedAll();
  await pageOp('L2', { op: 'set', id: 'o1', fields: { pricePerTon: 19 } });
  const ds = DIVS.datasets.find(d => d.key === 'quarry_sales');
  ok('the fields line_id, line_version and source, none shown by default; the dataset read at basic (every level that reads it)', ds && ds.fields.line_id && ds.fields.line_version && ds.fields.source
    && !ds.defaultColumns.some(c => /^line_|^source$/.test(c)) && ds.minTier === 'basic', ds && Object.keys(ds.fields));
  const rows = ds ? (await ds.load({ sql: pool_sql, companyCode: CO, authz: await authzOf('L1') }, {})).rows : [];
  const o1 = rows.find(r => r.line_id === 'o1'), qs = rows.find(r => r.line_id === QSS()), ts = rows.find(r => r.line_id === 'tsq-77-a');
  const stamp = (await lineOf('o1'))._t;
  ok('…o1: Office, its version the stamp of its last change; the scale-house sale: Scale house; the payroll line: Payroll',
    o1 && o1.source === 'Office' && o1.line_version === stamp && qs && qs.source === 'Scale house' && ts && ts.source === 'Payroll', [o1, qs, ts, stamp]);
}

const STEPS = [wiring, whoMay, cards, redate, stale, multi, undos, fromElsewhere, tombstones, chat, dataset, money, onlyNamed, compact];
(async () => {
  try {
    await setUp();
    for (const f of (process.env.QL_ONLY ? process.env.QL_ONLY.split(',') : STEPS.map(s => s.name))) {
      try { await STEPS.find(s => s.name === f)(); }
      catch (err) { ok(`${f} ran to the end`, false, (err && err.stack || String(err)).split('\n').slice(0, 4).join(' | ')); }
      E.hooks._beforeWrite = null; E.hooks._retryWait = null; failOnce = null; failAfter = null; script = null;
    }
  } catch (err) {
    failed++;
    console.log('  \u2717 threw: ' + (err && err.stack || err));
  } finally {
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
