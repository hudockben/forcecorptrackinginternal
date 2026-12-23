#!/usr/bin/env node
'use strict';
/**
 * The composite cards (a purchase order, or a delivery, made and its file
 * attached in one Confirm: registry.COMPOSITE_KINDS) when no runner takes
 * them, against a real Postgres (G0).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-composite-guard-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * A composite card left in the store (an interrupted one, a stuck one, one
 * proposed and never confirmed) must never be settled by landed() alone, which
 * would call it done while its file may not be on the order. Driven through
 * the real handlers (api/ai/mathis-actions.js, api/purchase-orders.js, the
 * sweep) with the neon driver swapped for this pool. The cards are made as
 * purchase-order creates and stored under a composite kind, as a card of the
 * runner's would be. Invented company, job and supplier only; no model and no
 * network.
 *
 * Covers: a stuck executing composite whose order was saved is settled
 * partial, never done; one whose order was not saved is cancelled by the
 * sweep with the cost row its attempt raised taken off; Cancel of an
 * interrupted one takes its cost row off and never says the change landed;
 * Cancel of one whose order was saved leaves it partial; the stored copy a
 * file of such a card minted and no document holds is dropped, saved order or
 * not; Confirm of a proposed or an interrupted composite is refused in words
 * (a 400, which every Mathis tab shows; a 409 with the card is only redrawn)
 * with nothing written; and its Undo says plainly that none is offered.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-composite-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
process.env.CRON_SECRET = 'sweep-secret';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';
delete process.env.ANTHROPIC_API_KEY;

// Object storage: an in-memory bucket behind global.fetch (no network).
const S3 = new Map();
global.fetch = async (url, init = {}) => {
  const key = new URL(String(url)).pathname.split('/').slice(2).map(x => decodeURIComponent(x)).join('/');
  const method = String(init.method || 'GET').toUpperCase();
  const res = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => String(body || '') });
  if (method === 'DELETE') { S3.delete(key); return res(204); }
  if (method === 'HEAD' || method === 'GET') return S3.has(key) ? res(200) : res(404, 'NoSuchKey');
  return res(400);
};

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

const jwt      = require('jsonwebtoken');
const poSync   = require(path.join(ROOT, 'api/lib/po-sync.js'));
const auth     = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx     = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const poHandler = require(path.join(ROOT, 'api/purchase-orders.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const sweepHandler = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const pool_sql = makeSql(pool);

const CO = 'POGUARDTEST';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-17';

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Guard Test Co', '{turf,paving,kiewit,quarry,purchase_orders}')", [CO]);
  const roles = { turf: 'admin', purchase_orders: 'admin' };
  const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                       VALUES ('demo.admin', $1, 'x', 'level1', $2, false) RETURNING id`, [CO, JSON.stringify(roles)]))[0].id;
  IDS['demo.admin'] = id;
  TOKENS['demo.admin'] = jwt.sign({ userId: id, username: 'demo.admin', name: 'demo.admin', companyCode: CO, role: 'level1',
    divisionRoles: roles }, process.env.JWT_SECRET);
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['mp1']);
  await blob('fct_project_mp1', { id: 'mp1', 'project-name': 'Maple Park Fields', 'job-number': '1001',
    bidItems: [{ cost_code: '200', sub_code: '', description: 'Stone Base' }] });
  await blob('fct_lists', { suppliers: [{ name: 'Acme Stone Co.' }], employees: [] });
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(h, method, url, body, extra) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: Object.assign({ authorization: 'Bearer ' + TOKENS['demo.admin'], 'x-fct-page-rev': '99' }, extra || {}) };
  await h(req, res);
  return res;
}
// The console that drew it: every claim it makes today.
// A cancel comes from a console that draws these cards (lane G refuses an
// older tab's); before lane G the claim is not read.
const CANCEL_CAPS = ['files', 'multi', 'po-file'];
const act = (method, url, body) => call(actHandler, method, url, body && Object.assign({ caps: ['files', 'multi'] }, body));
async function authzOf() {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS['demo.admin'] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread() {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS['demo.admin']]))[0].id);
}
let turnSeq = 0;
async function proposeCreate(title, thread) {
  const authz = await authzOf();
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS['demo.admin'], threadId: thread, turnId: `turn-guard-${++turnSeq}-${Date.now().toString(36)}`,
    message: `make a turf PO for ${title} on Maple Park Fields under Stone Base: 12 tons at $40 on 12/10`, today: TODAY, attachments: [], openNeeds: null,
  }, 'propose_purchase_order', { division: 'turf', job: 'Maple Park Fields', cost_code: 'Stone Base', title,
    deliveries: [{ date: '12/10', qty: 12, unit_cost: 40 }] });
  if (!out.card) throw new Error('setup card failed: ' + JSON.stringify(out));
  return Object.assign(out.card, { thread });
}
async function list(division) {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:${division}`]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
async function actionRow(id) { return (await q('SELECT * FROM mathis_actions WHERE id = $1', [id]))[0]; }
async function logOf(id) { return q('SELECT event FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]).then(r => r.map(e => e.event)); }
const storedItem = async id => (await q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [id]))[0];
const rowGone = async rowId => !(await q('SELECT 1 FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, rowId])).length;
const sweepNow = () => call(sweepHandler, 'GET', '/api/cron/mathis-actions-sweep', null, { authorization: 'Bearer sweep-secret' });

/**
 * A create card stored as a composite whose first attempt raised its cost row
 * (and, with `saved`, wrote its order) and then stopped, left in `status`.
 */
async function leftComposite(title, { status, ago, saved }) {
  const thread = await newThread();
  const card = await proposeCreate(title, thread);
  const po = (await storedItem(card.id)).request.call.body.purchaseOrder;
  const rowId = poSync.derivedRowId(card.id, po.id, po.lines[0].id);
  if (saved) {
    const r = await call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: po });
    if (r.statusCode !== 200) throw new Error('setup order failed: ' + JSON.stringify(r.body));
  }
  if (!saved) {
    await q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, po_num, units_purchased, unit_cost, material_cost, cost_code, sub_code)
             VALUES ($1, $2, 'turf', 'mp1', '2026-12-10', 'Material', $3, 12, 40, 480, '200', '')`, [rowId, CO, po.po_number]);
  }
  await q(`UPDATE mathis_actions SET kind = 'po.create.files', status = $2, confirmed_at = NOW() - $3::interval, confirmed_by = user_id, attempts = 1
           WHERE id = $1`, [card.id, status, ago]);
  return { card, po, rowId };
}

/**
 * The file of such a card, its copy stored under a key its attempt minted and
 * no document holds (seq 2, after the order): → the key.
 */
async function storedCopy(left, name) {
  const key = `${CO}/turf/mathis-guard/${left.card.id}/${name}`;
  S3.set(key, Buffer.from('%PDF-1.4 invented test file'));
  const target = { type: 'po', division: 'turf', poId: String(left.po.id), poNumber: left.po.po_number, projectId: 'mp1', lineId: null, via: 'own' };
  await q(`INSERT INTO mathis_action_items (action_id, seq, kind, division, record_id, request, status, result)
           VALUES ($1, 2, 'po.attach', 'turf', $2, $3::jsonb, 'proposed', $4::jsonb)`,
  [left.card.id, `po:${left.po.id}`, JSON.stringify({ target, file: { libraryId: 1, filedName: name, sizeBytes: 27 } }),
    JSON.stringify({ file: { phase: 'copied', ticket: { storageKey: key, documentId: `doc-${left.card.id}` } } })]);
  return key;
}

async function suite() {
  section('The composite kinds are named, and a purchase-order card is never routed to the file runner by what it carries');
  const isComposite = k => typeof registry.isComposite === 'function' && registry.isComposite(k);
  ok('registry names both composite kinds', isComposite('po.create.files') && isComposite('po.delivery.files')
    && !isComposite('po.create') && !isComposite('po.attach'));
  ok('a po.create card whose item carries an attach list is not a file card',
    !registry.isFileCard('po.create', [{ request: { attach: [{ libraryId: 1 }] } }]) && registry.isFileCard('po.attach', []));
  ok('the clean-up lists name both kinds', ['po.create.files', 'po.delivery.files'].every(k => actions.store.RELEASE_KINDS.includes(k)
    && actions.store.FILE_RELEASE_KINDS.includes(k)));

  section('A stuck composite whose order was saved: partial, never done');
  const a = await leftComposite('stone for field 1', { status: 'executing', ago: '5 minutes', saved: true });
  const read = await act('GET', `/api/ai/mathis-actions?id=${a.card.id}&thread=${a.card.thread}`);
  const stA = await actionRow(a.card.id);
  ok('the owner\'s read settles it partial, saying to check the paperclip', read.statusCode === 200 && stA.status === 'partial'
    && /The order was saved\. Its file may not be on it: open the order's paperclip to check\./.test(read.body.card && read.body.card.result && read.body.card.result.message || ''),
  [read.statusCode, stA.status, read.body.card && read.body.card.result]);
  ok('  never done, and the order stays', stA.status !== 'done' && (await list('turf')).some(o => o.id === a.po.id) && !(await logOf(a.card.id)).includes('settled_done'),
    await logOf(a.card.id));

  section('A stuck composite whose order was not saved: the sweep cancels it and takes its cost row off');
  const b = await leftComposite('stone for field 2', { status: 'executing', ago: '2 hours', saved: false });
  const sw = await sweepNow();
  const stB = await actionRow(b.card.id);
  ok('cancelled, never done', sw.statusCode === 200 && stB.status === 'cancelled' && !(await logOf(b.card.id)).includes('settled_done'),
    [sw.statusCode, stB.status, await logOf(b.card.id)]);
  ok('  the cost row its attempt raised came off', await rowGone(b.rowId));
  ok('  and nothing is on the list', !(await list('turf')).some(o => o.id === b.po.id));

  section('The stored copy of a file no document holds is dropped, order saved or not');
  const g = await leftComposite('stone for field 7', { status: 'executing', ago: '2 hours', saved: false });
  const gKey = await storedCopy(g, 'invoice-0007.pdf');
  const h = await leftComposite('stone for field 8', { status: 'executing', ago: '2 hours', saved: true });
  const hKey = await storedCopy(h, 'invoice-0008.pdf');
  await sweepNow();
  ok('the sweep cancels the one with no order and drops its copy', (await actionRow(g.card.id)).status === 'cancelled' && !S3.has(gKey),
    [(await actionRow(g.card.id)).status, S3.has(gKey)]);
  ok('  and settles the one whose order was saved partial, dropping its copy too', (await actionRow(h.card.id)).status === 'partial' && !S3.has(hKey)
    && (await list('turf')).some(o => o.id === h.po.id), [(await actionRow(h.card.id)).status, S3.has(hKey)]);

  section('Cancel of an interrupted composite');
  const c = await leftComposite('stone for field 3', { status: 'interrupted', ago: '1 minute', saved: false });
  const cx = await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: c.card.id, thread: c.card.thread, caps: CANCEL_CAPS });
  ok('cancelled: its cost row came off, nothing saved', cx.statusCode === 200 && cx.body.card && cx.body.card.status === 'cancelled'
    && /Cancelled: 1 cost row the interrupted attempt had raised came off\. Nothing was saved\./.test(cx.body.card.result && cx.body.card.result.message || '')
    && await rowGone(c.rowId), [cx.statusCode, cx.body]);
  const d = await leftComposite('stone for field 4', { status: 'interrupted', ago: '1 minute', saved: true });
  const dx = await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: d.card.id, thread: d.card.thread, caps: CANCEL_CAPS });
  ok('one whose order was saved is left partial: never "it is done", never cancelled', dx.body.card && dx.body.card.status === 'partial'
    && !/had landed|it is done/.test(JSON.stringify(dx.body)) && (await actionRow(d.card.id)).status === 'partial'
    && (await list('turf')).some(o => o.id === d.po.id), [dx.statusCode, dx.body]);
  // Its Undo: never "a move". An older tab is told in plain words; a tab
  // that knows these cards gets the order's own Undo.
  const ux = await act('POST', '/api/ai/mathis-actions', { op: 'undo', id: d.card.id, thread: d.card.thread, today: TODAY });
  ok('its Undo from an older tab is refused in plain words, never "No Undo for a move"', ux.statusCode !== 200 && !/move/i.test(ux.body.error || '')
    && /Undo is not (offered|available)|out of date/.test(ux.body.error || ''), [ux.statusCode, ux.body.error]);
  const un = await act('POST', '/api/ai/mathis-actions', { op: 'undo', id: d.card.id, thread: d.card.thread, today: TODAY, caps: CANCEL_CAPS, mode: 'order' });
  ok('  and from a current tab it opens the order\'s delete card', un.statusCode === 200 && un.body.card && un.body.card.kind === 'po.delete'
    && !/move/i.test(JSON.stringify(un.body)), [un.statusCode, un.body.error, un.body.card && un.body.card.kind]);

  section('Confirm of a composite is refused, with nothing written');
  const thread = await newThread();
  const e = await proposeCreate('stone for field 5', thread);
  const po = (await storedItem(e.id)).request.call.body.purchaseOrder;
  await q("UPDATE mathis_actions SET kind = 'po.create.files' WHERE id = $1", [e.id]);
  const logBefore = await logOf(e.id);
  const cf = await act('POST', '/api/ai/mathis-actions', { op: 'confirm', id: e.id, thread });
  const stE = await actionRow(e.id);
  ok('refused in words a Mathis tab shows (400, not a 409 it only redraws)', cf.statusCode === 400 && /can no longer be confirmed|out of date/.test(cf.body.error || ''), [cf.statusCode, cf.body.error]);
  ok('  the card is left as it was: proposed, not claimed, nothing logged', stE.status === 'proposed' && Number(stE.attempts || 0) === 0
    && JSON.stringify(await logOf(e.id)) === JSON.stringify(logBefore), [stE.status, stE.attempts, await logOf(e.id)]);
  ok('  no order and no cost row', !(await list('turf')).some(o => o.id === po.id)
    && !(await q('SELECT 1 FROM daily_tracking WHERE company_code = $1 AND po_num = $2', [CO, po.po_number])).length);
  const f = await leftComposite('stone for field 6', { status: 'interrupted', ago: '1 minute', saved: false });
  const cf2 = await act('POST', '/api/ai/mathis-actions', { op: 'confirm', id: f.card.id, thread: f.card.thread });
  ok('an interrupted one is refused too, and stays interrupted for Cancel or the sweep', cf2.statusCode === 400
    && (await actionRow(f.card.id)).status === 'interrupted' && !(await list('turf')).some(o => o.id === f.po.id), [cf2.statusCode, cf2.body.error]);
}

(async () => {
  try {
    await setUp();
    await suite();
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
