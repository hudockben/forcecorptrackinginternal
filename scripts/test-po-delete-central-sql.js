#!/usr/bin/env node
'use strict';
/**
 * Who deletes a whole purchase order, and who brings a deleted one back —
 * the owner's call of 2026-12-30: central purchasing (a login whose reach to a
 * division's orders comes only through its Purchasing role) no longer deletes
 * them. Checked against a real Postgres through the real handlers, each login
 * with a signed token:
 *
 *   api/purchase-orders.js DELETE (the Purchase Orders page's ✕), its restore
 *   (POST with req.mathis.restore, what Mathis's restore card sends), and
 *   Mathis's po.delete and po.restore cards end to end (api/lib/mathis-actions
 *   propose, then the confirm through api/ai/mathis-actions.js), on Turf,
 *   Paving, Kiewit Pinetree, Kiewit Mansio, Quarry and General orders, for:
 *   Purchasing level 3, Purchasing admin, Purchasing level 2, Turf level 3 +
 *   Purchasing level 1, Turf level 2 + Purchasing level 3, Turf admin, a
 *   company admin (admin in every division), a company admin with no role map
 *   (users.role admin), a platform admin, Paving level 3 alone, Turf level 2
 *   alone, and two company admins whose reach to some lists is Purchasing's
 *   only (admin in Turf, Paving and Purchasing; no role map with the divisions
 *   list Turf + Purchasing): central purchasing on those lists.
 *
 * The rule: level 3 or admin in the order's own division deletes and restores
 * it, whatever its Purchasing level; Purchasing level 3 and admin keep
 * General orders (the General list's division is purchasing); a platform
 * admin deletes everywhere, and a company admin wherever it holds level 3 or
 * admin in the list (granting that role in Manage Users restores the delete).
 * Everything else (approving, editing, deliveries) is untouched.
 *
 * Moving a division's order INTO General takes the same level 3 or admin in
 * that division (the owner's call of 2027-01-01, review finding B1): before
 * it, central purchasing could move the order to General and delete it there
 * as a General order, and a Purchasing level 2 move alone took the job's cost
 * rows off. Section I: the page's POST (and what a page open since before the
 * rule is answered), the two steps, Mathis's move card proposed and confirmed,
 * its Undo, moves between divisions and out of General (unchanged), and the
 * other ways an order might leave a division for General.
 *
 * Moving a division's order into ANOTHER division takes the same level 3 or
 * admin in the division it leaves, for a login that reaches that division's
 * orders only through its Purchasing role (the owner's call of 2027-01-01,
 * review findings RB1/RB2): before it, such a login holding level 3 in
 * another division moved the order there and deleted it, and a Purchasing
 * level 2 move alone took the job's cost rows off. A login whose own role in
 * the division changes orders moves them as before. Section J: the page's
 * POST (and what a page open since before the rule is answered) and Mathis's
 * move card proposed and confirmed, every login on Turf, Paving, Quarry and
 * General orders into every other division; the two steps; the notes on the
 * Undo a move does not have; other ways out; the page and server agreeing.
 *
 * The Undo of a delete or a restore refused for central purchasing says the
 * reason (the division), not "your level" (section E2).
 *
 * Also: the Undo of a Mathis create (it deletes the order) and of the
 * Procurement sheet's "raise one PO" follow the rule; the job pages' delete
 * (the whole-list PUT) was already the division's own level and stays so; the
 * Mathis help no longer tells central purchasing it deletes on the Purchase
 * Orders page.
 *
 * Every check states the NEW rule, worked out from the logins' roles in this
 * file (never from the code under test): the ones where the rule changed fail
 * before it and pass after; the rest, marked (control), pass on both — before
 * meaning 70005166 for sections A-H, 14e847d for section I and 76923dba for
 * section J.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-delete-central-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * No model is called: the Anthropic SDK is swapped for a stand-in that never
 * reaches the network, and the cards are proposed through the action layer the
 * model's tool call reaches. Company Z30CO; every order id starts "z30s-"
 * (purchase_orders.id is one key across companies). Invented names only.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'po-delete-central-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The SDK is replaced below; this placeholder only satisfies a "configured?"
// check should one be made. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 6 });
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
{
  const sdkPath = require.resolve('@anthropic-ai/sdk');
  function NoModel() {
    this.messages = { create: () => Promise.reject(new Error('no model in this test')) };
  }
  require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: NoModel };
}

const jwt       = require('jsonwebtoken');
const auth      = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx      = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions   = require(path.join(ROOT, 'api/lib/mathis-actions'));
const help      = require(path.join(ROOT, 'api/lib/mathis-help.js'));
const procK     = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/procurement.js'));
const poHandler  = require(path.join(ROOT, 'api/purchase-orders.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const pool_sql = makeSql(pool);

const CO = 'Z30CO';
const P = 'z30s-';
const GENERAL = 'purchase_orders';
const SOURCES = ['turf', 'paving', 'kiewit', 'mansio', 'quarry'];
const DIVS = SOURCES.concat([GENERAL]);
const LABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio', quarry: 'Quarry', purchase_orders: 'General' };
const ALL_ADMIN = { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', quarry: 'admin', purchase_orders: 'admin' };

// [username, label, division_roles (null: no map), users.role, platform]
const LOGINS = [
  ['z30.buy3',  'Purchasing L3',              { purchase_orders: 'level3' },                 'level3', false],
  ['z30.buyA',  'Purchasing admin',           { purchase_orders: 'admin' },                  'admin',  false],
  ['z30.buy2',  'Purchasing L2',              { purchase_orders: 'level2' },                 'level2', false],
  ['z30.t3p1',  'Turf L3 + Purchasing L1',    { turf: 'level3', purchase_orders: 'level1' }, 'level3', false],
  ['z30.t2p3',  'Turf L2 + Purchasing L3',    { turf: 'level2', purchase_orders: 'level3' }, 'level2', false],
  ['z30.turfA', 'Turf admin',                 { turf: 'admin' },                             'admin',  false],
  ['z30.coA',   'company admin',              ALL_ADMIN,                                     'admin',  false],
  ['z30.coL',   'company admin, no role map', null,                                          'admin',  false],
  ['z30.plat',  'platform admin',             null,                                          'admin',  true],
  ['z30.pav3',  'Paving L3 only',             { paving: 'level3' },                          'level3', false],
  ['z30.t2',    'Turf L2 only',               { turf: 'level2' },                            'level2', false],
  // A company admin (users.role admin, what Manage Users reads) whose admin
  // roles are Turf, Paving and Purchasing only: on Kiewit, Mansio and Quarry
  // orders its reach is Purchasing's, so it is central purchasing there.
  ['z30.coTP',  'company admin, Turf + Paving + Purchasing admin', { turf: 'admin', paving: 'admin', purchase_orders: 'admin' }, 'admin', false],
  // A company admin with no role map whose own divisions list is Turf and
  // Purchasing: the same, on every list but those two.
  ['z30.coLd',  'company admin, no role map, divisions Turf + Purchasing', null, 'admin', false, ['turf', GENERAL]],
];
const BY = Object.fromEntries(LOGINS.map(([u, label, roles, role, platform, divisions]) => [u, { u, label, roles, role, platform, divisions: divisions || null }]));

// ── The rule, from the roles alone ──────────────────────────────────────────
/** The login's level in one division ('level3', 'admin', ...) or null. */
function levelIn(L, d) {
  if (L.platform) return 'admin';
  if (L.roles) return L.roles[d] && L.roles[d] !== 'no_access' ? L.roles[d] : null;
  return (L.divisions || DIVS).includes(d) ? L.role : null;   // no map: its own divisions list, else the company's, at users.role
}
const high = l => l === 'level3' || l === 'admin';
/** Reaches the division's orders at all: its own role, or a Purchasing role into a source list or General. */
const reaches = (L, d) => Boolean(levelIn(L, d)) || Boolean(levelIn(L, GENERAL) && DIVS.includes(d));
/** May delete (and restore) the division's orders: level 3 or admin in that division itself. */
const mayDelete = (L, d) => reaches(L, d) && high(levelIn(L, d));
/** Central purchasing on a division order: Purchasing level 3/admin, not level 3/admin in the division. */
const isCentral = (L, d) => d !== GENERAL && reaches(L, d) && !mayDelete(L, d) && high(levelIn(L, GENERAL));
/** May change (upload) the division's orders: level 2 and up there, or through Purchasing. */
const mayChange = (L, d) => reaches(L, d) && (['level2', 'level3', 'admin'].includes(levelIn(L, d)) || ['level2', 'level3', 'admin'].includes(levelIn(L, GENERAL)));

/** What central purchasing is told when an order delete (or its Undo) is refused, per list. */
const CENTRAL_REASON = Object.fromEntries(SOURCES.map(d => [d,
  `Central purchasing does not delete ${LABEL[d]} orders: deleting one takes level 3 or admin in ${LABEL[d]} itself.`]));
const CENTRAL_UNDO = Object.fromEntries(SOURCES.map(d => [d, `Undo is not offered. ${CENTRAL_REASON[d]}`]));

const TOKENS = {};
const IDS = {};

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

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Z30 Test Co', '{turf,paving,kiewit,mansio,quarry,purchase_orders}')", [CO]);
  for (const L of Object.values(BY)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin, divisions)
                         VALUES ($1, $2, 'x', $3, $4, $5, $6) RETURNING id`,
      [L.u, CO, L.role, L.roles ? JSON.stringify(L.roles) : null, L.platform, L.divisions]))[0].id;
    IDS[L.u] = id;
    TOKENS[L.u] = jwt.sign({ userId: id, username: L.u, name: L.u, companyCode: CO, role: L.role,
      divisionRoles: L.roles || undefined, isPlatformAdmin: L.platform }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['tj1']);
  await blob('fct_project_tj1', { id: 'tj1', 'project-name': 'Maple Grove Field', 'job-number': '30-101',
    bidItems: [{ cost_code: '02-200', sub_code: '10', description: 'Stone Base' }] });
  await blob('fct_lists', { suppliers: [{ name: 'Test Supply Co' }], employees: [] });
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write() { return true; } };
}
async function call(h, method, url, body, as, mathis) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as], 'x-fct-page-rev': '99' } };
  // What the action layer sets on the request in-process (api/lib/mathis-actions/invoke.js).
  if (mathis) req.mathis = mathis;
  await h(req, res);
  return res;
}
const page = (method, url, body, as, mathis) => call(poHandler, method, url, body, as, mathis);
const act = (body, as) => call(actHandler, 'POST', '/api/ai/mathis-actions', body, as);

async function list(division) {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:${division}`]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
const stored = async (division, id) => (await list(division)).some(o => o && o.id === id);

let seq = 0;
/** A fresh order in `division`, stored through the page's POST as the platform admin. */
async function seed(division) {
  const n = ++seq;
  const po = { id: `${P}${division.slice(0, 3)}-${n}`, po_number: 'PO-' + String(5000 + n), title: 'Crushed stone load ' + n,
    supplier: 'Test Supply Co', status: 'pending', date_created: '2026-12-01', project_id: '', cost_code: '', sub_code: '', notes: '', lines: [] };
  const r = await page('POST', `/api/purchase-orders?division=${division}`, { purchaseOrder: po }, 'z30.plat');
  if (r.statusCode !== 200 || !r.body || !r.body.ok) throw new Error(`seed ${po.id} failed: ${r.statusCode} ${JSON.stringify(r.body)}`);
  return po;
}
/** Seeded, then deleted by the platform admin: a tombstone to restore. */
async function seedDeleted(division) {
  const po = await seed(division);
  const r = await page('DELETE', `/api/purchase-orders?division=${division}&id=${encodeURIComponent(po.id)}`, null, 'z30.plat');
  if (r.statusCode !== 200) throw new Error(`delete ${po.id} failed: ${r.statusCode}`);
  const t = await q("SELECT snapshot FROM record_tombstones WHERE company_code = $1 AND kind = 'po' AND scope = $2 AND record_id = $3", [CO, division, po.id]);
  return { po, snapshot: t.length ? t[0].snapshot : po };
}

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
async function propose(user, tool, input, message) {
  const authz = await authzOf(user);
  const thread = await newThread(user);
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: `z30-turn-${Date.now().toString(36)}-${++turnSeq}`,
    message, today: new Date().toISOString().slice(0, 10), attachments: [], openNeeds: [],
  }, tool, input);
  return Object.assign(out, { thread });
}
const confirm = (user, card, extra) => act(Object.assign({ op: 'confirm', id: card.id, thread: card.thread }, extra || {}), user);

// ── A. The Purchase Orders page's DELETE ────────────────────────────────────
async function deletes() {
  section('A. DELETE /api/purchase-orders (the Purchase Orders page\'s ✕), every login on every list');
  for (const L of Object.values(BY)) {
    for (const d of DIVS) {
      const po = await seed(d);
      const r = await page('DELETE', `/api/purchase-orders?division=${d}&id=${encodeURIComponent(po.id)}`, null, L.u);
      const still = await stored(d, po.id);
      const want = mayDelete(L, d);
      const tag = `${L.label} on a ${LABEL[d]} order`;
      if (want) {
        ok(`(control) ${tag}: deletes it (200, gone)`, r.statusCode === 200 && r.body && r.body.ok && !still, { status: r.statusCode, body: r.body, still });
      } else if (isCentral(L, d)) {
        ok(`${tag}: central purchasing is refused (403) and the order is kept`, r.statusCode === 403 && still, { status: r.statusCode, body: r.body, still });
        ok(`  and is told why, in words a toast can show: level 3 or admin in ${LABEL[d]}, and that the order is kept`,
          r.body && typeof r.body.detail === 'string'
            && r.body.detail === `Deleting a ${LABEL[d]} order takes level 3 or admin in ${LABEL[d]}. Your Purchasing level can change the order but not delete it, so it is kept.`,
          r.body);
      } else {
        ok(`(control) ${tag}: refused (403), the order kept${reaches(L, d) ? '' : ' (no access to the list)'}`, r.statusCode === 403 && still, { status: r.statusCode, body: r.body, still });
      }
    }
  }
}

// ── B. The restore the handler itself gates (Mathis's restore card sends it) ─
async function serverRestores() {
  section('B. A deleted order brought back (POST with req.mathis.restore), every login on every list');
  for (const L of Object.values(BY)) {
    for (const d of DIVS) {
      const { po, snapshot } = await seedDeleted(d);
      const r = await page('POST', `/api/purchase-orders?division=${d}`, { purchaseOrder: snapshot }, L.u,
        { restore: { order: true }, requireUniqueNumber: true, rowSeed: 'z30-restore-' + po.id });
      const back = await stored(d, po.id);
      const want = mayDelete(L, d);
      const tag = `${L.label} restoring a ${LABEL[d]} order`;
      if (want) {
        ok(`(control) ${tag}: brought back (200)`, r.statusCode === 200 && r.body && r.body.ok && back, { status: r.statusCode, body: r.body, back });
      } else if (isCentral(L, d)) {
        ok(`${tag}: central purchasing is refused (403), the order stays deleted`, r.statusCode === 403 && !back, { status: r.statusCode, body: r.body, back });
        ok('  with the reason', r.body && r.body.detail === `Restoring a ${LABEL[d]} order takes level 3 or admin in ${LABEL[d]}. Your Purchasing level can change ${LABEL[d]} orders but not restore one.`, r.body);
      } else {
        ok(`(control) ${tag}: refused (403), the order stays deleted`, r.statusCode === 403 && !back, { status: r.statusCode, body: r.body, back });
      }
    }
  }
}

// ── C. Mathis's delete card ─────────────────────────────────────────────────
async function deleteCards() {
  section('C. Mathis po.delete card, proposed and confirmed, every login on every list');
  for (const L of Object.values(BY)) {
    for (const d of DIVS) {
      const po = await seed(d);
      const p = await propose(L.u, 'propose_purchase_order_delete', { division: d, po: po.po_number }, `delete ${po.po_number}`);
      const want = mayDelete(L, d);
      const tag = `${L.label}, card to delete a ${LABEL[d]} order`;
      if (want) {
        const c = p.card ? await confirm(L.u, p.card, { confirmText: po.po_number }) : null;
        const still = await stored(d, po.id);
        ok(`(control) ${tag}: made, and its confirm deletes the order`, p.card && p.card.kind === 'po.delete' && c && c.statusCode === 200
          && c.body.card && c.body.card.status === 'done' && !still, { error: p.error, status: c && c.statusCode, card: c && c.body && c.body.card && c.body.card.status, still });
      } else {
        const still = await stored(d, po.id);
        if (isCentral(L, d)) {
          ok(`${tag}: refused for central purchasing, nothing proposed, the order kept`, !p.card && still, p.card ? p.card.kind : p.error);
          ok('  saying who does delete it', typeof p.error === 'string'
            && p.error.includes(`Central purchasing does not delete ${LABEL[d]} orders: deleting one takes level 3 or admin in ${LABEL[d]} itself.`), p.error);
        } else {
          ok(`(control) ${tag}: refused, nothing proposed, the order kept`, !p.card && still, p.card ? p.card.kind : p.error);
        }
      }
    }
  }
}

// ── D. Mathis's restore card ────────────────────────────────────────────────
async function restoreCards() {
  section('D. Mathis po.restore card, proposed and confirmed, every login on every list');
  for (const L of Object.values(BY)) {
    for (const d of DIVS) {
      const { po } = await seedDeleted(d);
      const p = await propose(L.u, 'propose_purchase_order_restore', { division: d, po: po.po_number }, `restore ${po.po_number}`);
      const want = mayDelete(L, d);
      const tag = `${L.label}, card to restore a ${LABEL[d]} order`;
      if (want) {
        const c = p.card ? await confirm(L.u, p.card) : null;
        const back = await stored(d, po.id);
        ok(`(control) ${tag}: made, and its confirm brings the order back`, p.card && p.card.kind === 'po.restore' && c && c.statusCode === 200
          && c.body.card && c.body.card.status === 'done' && back, { error: p.error, status: c && c.statusCode, card: c && c.body && c.body.card && c.body.card.status, back });
      } else {
        const back = await stored(d, po.id);
        if (isCentral(L, d)) {
          ok(`${tag}: refused for central purchasing, nothing proposed, the order stays deleted`, !p.card && !back, p.card ? p.card.kind : p.error);
          ok('  saying who does restore it', typeof p.error === 'string'
            && p.error.includes(`Central purchasing does not restore ${LABEL[d]} orders: restoring one takes level 3 or admin in ${LABEL[d]} itself.`), p.error);
        } else {
          ok(`(control) ${tag}: refused, nothing proposed, the order stays deleted`, !p.card && !back, p.card ? p.card.kind : p.error);
        }
      }
    }
  }
}

// ── E. Undo: a Mathis create's Undo deletes the order ───────────────────────
async function undos() {
  section('E. Undo of a Mathis card follows the same rule');
  // Purchasing level 3 raises a Turf order (it may: canUpload through Purchasing).
  {
    const msg = 'make a turf PO to Test Supply Co for 12 tons of crushed stone on Maple Grove Field under Stone Base, 12 at $30 on 12/2';
    const p = await propose('z30.buy3', 'propose_purchase_order', { division: 'turf', job: 'Maple Grove Field', cost_code: 'Stone Base',
      supplier: 'Test Supply Co', title: 'crushed stone', deliveries: [{ date: '12/2', qty: 12, unit_cost: 30 }] }, msg);
    ok('(control) Purchasing L3 may raise a Turf order with a card', p.card && p.card.kind === 'po.create', p.error || p.card);
    const c = p.card ? await confirm('z30.buy3', p.card) : null;
    ok('(control)   and its confirm lands', c && c.statusCode === 200 && c.body.card && c.body.card.status === 'done', c && c.body);
    const undo = c && c.body.card && c.body.card.result && c.body.card.result.undo;
    ok('its Undo (a delete) is not offered to central purchasing',
      undo && undo.offered === false, undo);
    // Not "at your level … ask a level 3 user": a Purchasing admin is told
    // the reason, which is the division (finding F1 of the review).
    ok('  and its note says why: central purchasing does not delete Turf orders, Turf\'s own level 3 or admin does',
      undo && undo.note === CENTRAL_UNDO.turf, undo);
    const u = p.card ? await act({ op: 'undo', id: p.card.id, thread: p.thread }, 'z30.buy3') : null;
    ok('  and an Undo asked anyway is refused (403), no delete card made', u && u.statusCode === 403 && !(u.body && u.body.card && u.body.card.kind === 'po.delete' && u.body.card.status === 'proposed'),
      u && [u.statusCode, u.body && u.body.error]);
    ok('  with the same reason', u && u.body && typeof u.body.error === 'string' && u.body.error.includes(CENTRAL_REASON.turf), u && u.body);
    // Had a delete card been made, its confirm is what would take the order:
    // confirmed here if there is one, and the order must still be there.
    const undoCard = u && u.body && u.body.card && u.body.card.kind === 'po.delete' ? u.body.card : null;
    const uc = undoCard ? await confirm('z30.buy3', undoCard, { confirmText: undoCard.confirm && undoCard.confirm.typed }) : null;
    const made = c && c.body.card && c.body.card.record;
    ok('  and the order is still on the Turf list (any delete card the Undo made, confirmed, takes nothing)',
      Boolean(made) && (await list('turf')).some(o => o.po_number === made), { made, undoConfirm: uc && [uc.statusCode, uc.body && uc.body.card && uc.body.card.status] });
  }
  // The same login on a General order: purchasing's own list, Undo kept.
  {
    const msg = 'make a general PO to Test Supply Co for office paper, 4 boxes at $25 on 12/2';
    const p = await propose('z30.buy3', 'propose_purchase_order', { division: GENERAL, supplier: 'Test Supply Co', title: 'office paper',
      deliveries: [{ date: '12/2', qty: 4, unit_cost: 25 }] }, msg);
    const c = p.card ? await confirm('z30.buy3', p.card) : null;
    ok('(control) Purchasing L3 raises a General order with a card', c && c.statusCode === 200 && c.body.card && c.body.card.status === 'done', p.error || (c && c.body));
    const undo = c && c.body.card && c.body.card.result && c.body.card.result.undo;
    ok('(control)   its Undo is offered', undo && undo.offered === true, undo);
    const u = p.card ? await act({ op: 'undo', id: p.card.id, thread: p.thread }, 'z30.buy3') : null;
    ok('(control)   Undo opens a delete card', u && u.statusCode === 200 && u.body.card && u.body.card.kind === 'po.delete', u && u.body);
    const made = c && c.body.card && c.body.card.record;
    const dc = u && u.body.card ? await confirm('z30.buy3', u.body.card, { confirmText: u.body.card.confirm && u.body.card.confirm.typed }) : null;
    ok('(control)   and its confirm deletes the General order', dc && dc.statusCode === 200 && !(await list(GENERAL)).some(o => o.po_number === made), dc && dc.body);
  }
  // A division level 3 deletes a Turf order by card; its Undo restores it.
  {
    const po = await seed('turf');
    const p = await propose('z30.t3p1', 'propose_purchase_order_delete', { division: 'turf', po: po.po_number }, `delete ${po.po_number}`);
    const c = p.card ? await confirm('z30.t3p1', p.card, { confirmText: po.po_number }) : null;
    const undo = c && c.body.card && c.body.card.result && c.body.card.result.undo;
    ok('(control) Turf L3 + Purchasing L1 deletes a Turf order by card, and is offered its Undo', c && c.statusCode === 200 && undo && undo.offered === true, c && c.body);
    const u = p.card ? await act({ op: 'undo', id: p.card.id, thread: p.thread }, 'z30.t3p1') : null;
    const rc = u && u.body.card ? await confirm('z30.t3p1', u.body.card) : null;
    ok('(control)   Undo opens a restore card whose confirm brings it back', u && u.statusCode === 200 && u.body.card && u.body.card.kind === 'po.restore'
      && rc && rc.statusCode === 200 && await stored('turf', po.id), [u && u.body && u.body.card && u.body.card.kind, rc && rc.statusCode]);
  }
  // The Procurement sheet's "raise one PO": its Undo deletes the order.
  for (const [u, want] of [['z30.t2p3', false], ['z30.t3p1', true], ['z30.turfA', true], ['z30.coA', true], ['z30.plat', true], ['z30.buy3', false], ['z30.t2', false]]) {
    const a = await authzOf(u);
    const got = procK.fromProcurementUndoPolicy(a, 'turf');
    ok(`${u === 'z30.t2p3' ? '' : '(control) '}Procurement "raise one PO", its Undo (a delete), ${BY[u].label}: ${want ? 'allowed' : 'refused'}`
      + (u === 'z30.t2p3' ? ' (Turf level 2 changes the sheet; its Purchasing level 3 no longer deletes the order)' : ''),
    got.ok === want, got);
  }
}

// ── E2. The Undo notes that used to blame "your level" (finding F1) ─────────
async function undoNotes() {
  section('E2. Central purchasing\'s Undo notes name the reason, everywhere an Undo of a delete is refused');
  const exec = require(path.join(ROOT, 'api/lib/mathis-actions/execute.js'));
  const composite = require(path.join(ROOT, 'api/lib/mathis-actions/composite.js'));
  const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
  const recNum = 'PO-0123';
  // A done create's Undo offer (execute.js undoOffer), on each list.
  for (const [u, d, want] of [['z30.buyA', 'paving', CENTRAL_UNDO.paving], ['z30.buy3', 'quarry', CENTRAL_UNDO.quarry],
    ['z30.coTP', 'mansio', CENTRAL_UNDO.mansio],
    ['z30.buy2', 'turf', `Undo is not available at your level. Ask a level 3 user to delete ${recNum}.`]]) {
    const a = await authzOf(u);
    const o = exec.undoOffer(a, { kind: 'po.create', division: d, card: { record: recNum } }, {}, true, false);
    const control = u === 'z30.buy2';
    ok(`${control ? '(control) ' : ''}${BY[u].label}, a done ${LABEL[d]} create: no Undo, and the note ${control ? 'keeps the level 2 sentence' : 'is central purchasing\'s reason'}`,
      o.offered === false && o.note === want, o);
  }
  // A done delete's Undo (a restore), from a card done before this change.
  {
    const a = await authzOf('z30.buy3');
    const o = exec.undoOffer(a, { kind: 'po.delete', division: 'turf', card: { record: recNum } }, {}, true, false);
    ok('Purchasing L3, a Turf delete done before this change: its Undo (a restore) is not offered, and says why',
      o.offered === false && o.note === `Undo is not offered. Central purchasing does not restore Turf Management orders: restoring one takes level 3 or admin in Turf Management itself.`, o);
  }
  // The composite card (an order made with its file): its "Undo order", and
  // the note its done card shows the asker.
  {
    const a = await authzOf('z30.buyA');
    const row = { id: 'z30-composite-fake', kind: 'po.create.files', status: 'done', finished_at: new Date().toISOString(), division: 'turf',
      user_id: IDS['z30.buyA'], company_code: CO, card: { record: recNum, title: 'Order with its file', files: [], result: { ok: true, orderLanded: true, message: `Created ${recNum} in Turf Management.` } },
      result: { ok: true, orderLanded: true } };
    const r = await composite.undo({ sql: pool_sql, authz: a, authorization: 'Bearer ' + TOKENS['z30.buyA'] }, row,
      { threadId: 1, mode: 'order', caps: [registry.PO_FILE_CAP] });
    ok('Purchasing admin, "Undo order" on a done Turf order-with-file card: refused (403) with central purchasing\'s reason',
      r.status === 403 && r.body && r.body.error === CENTRAL_UNDO.turf, r.body && r.body.error);
    const shown = exec.clientCard(row, a);
    const un = shown && shown.result && shown.result.undo;
    ok('  and the card as the asker reads it gives the same reason', un && un.offered === false && un.note === CENTRAL_UNDO.turf, un);
    const a2 = await authzOf('z30.t2');
    const r2 = await composite.undo({ sql: pool_sql, authz: a2, authorization: 'Bearer ' + TOKENS['z30.t2'] }, Object.assign({}, row, { user_id: IDS['z30.t2'] }),
      { threadId: 1, mode: 'order', caps: [registry.PO_FILE_CAP] });
    ok('(control) Turf L2 alone: the level 2 sentence, as before', r2.status === 403 && r2.body
      && r2.body.error === `Undo is not available at your level. Ask a level 3 user to delete ${recNum}.`, r2.body && r2.body.error);
  }
  // The Procurement sheet's "raise one PO": its Undo deletes the order.
  {
    const row = { kind: 'po.create.from-procurement', division: 'turf', card: { record: recNum } };
    const item = { kind: 'po.create.from-procurement', request: { projectId: 'tj1', rowIds: [] }, after: { order: { id: 'x' } } };
    const a = await authzOf('z30.t2p3');
    const o = exec.undoOffer(a, row, item, true, false);
    ok('Turf L2 + Purchasing L3, a done "raise one PO": no Undo, and the note is central purchasing\'s reason',
      o.offered === false && o.note === CENTRAL_UNDO.turf, o);
    const a2 = await authzOf('z30.t2');
    const o2 = exec.undoOffer(a2, row, item, true, false);
    ok('(control) Turf L2 alone: the sheet\'s level sentence, as before',
      o2.offered === false && o2.note === 'Undo is not available at your level. An admin or level 3 can delete the order.', o2);
    // The Undo pressed on such a card (execute.js undoRow): a stored done card.
    const store = require(path.join(ROOT, 'api/lib/mathis-actions/store.js'));
    const thread = await newThread('z30.t2p3');
    const id = store.newActionId();
    const saved = await store.saveForTurn(pool_sql, { id, companyCode: CO, userId: IDS['z30.t2p3'], username: 'z30.t2p3', threadId: thread,
      turnId: `z30-proc-${Date.now().toString(36)}`, sourceText: 'raise one PO', kind: 'po.create.from-procurement', verb: 'create', division: 'turf',
      status: 'proposed', card: { record: recNum, title: 'Raise one PO' } },
    [{ kind: 'po.create.from-procurement', division: 'turf', recordId: 'z30s-proc-1', request: item.request, after: item.after, status: 'done' }]);
    await store.setState(pool_sql, saved.row.id, { status: 'done', result: { ok: true }, finished: true });
    const u = await act({ op: 'undo', id: saved.row.id, thread }, 'z30.t2p3');
    ok('  and its Undo pressed anyway: refused (403) with the same reason', u.statusCode === 403 && u.body && u.body.error === CENTRAL_UNDO.turf,
      [u.statusCode, u.body && u.body.error]);
  }
}

// ── E3. A company admin whose reach to a list is only Purchasing (finding B3) ─
async function companyAdminGrant() {
  section('E3. A company admin deletes where it holds level 3 or admin in the list; granting that role restores the delete');
  const L = BY['z30.coTP'];
  const po = await seed('quarry');
  const r1 = await page('DELETE', `/api/purchase-orders?division=quarry&id=${encodeURIComponent(po.id)}`, null, L.u);
  ok('company admin (Turf + Paving + Purchasing admin) on a Quarry order: refused (403), kept', r1.statusCode === 403 && await stored('quarry', po.id), [r1.statusCode, r1.body]);
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(Object.assign({}, L.roles, { quarry: 'admin' })), IDS[L.u]]);
  const r2 = await page('DELETE', `/api/purchase-orders?division=quarry&id=${encodeURIComponent(po.id)}`, null, L.u);
  ok('(control) given Quarry admin in Manage Users, the same login deletes it (no new sign-in: roles are read per request)',
    r2.statusCode === 200 && !(await stored('quarry', po.id)), [r2.statusCode, r2.body]);
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(L.roles), IDS[L.u]]);
}

// ── I. A division's order moved to General: level 3 or admin in that division ─
// The owner's call (2027-01-01, review finding B1): central purchasing could
// take a division's order away in two steps — move it into General (a move
// took only canUpload in the list it left), then delete it there as a General
// order; a Purchasing level 2 move alone already took the job's cost rows off.
// Now a move OUT of a division INTO General takes what deleting the order in
// that division takes (canDeleteOrder: level 3 or admin in it) — on the
// page's POST, Mathis's po.move card (propose and confirm) and the page's
// Division select. Moves between divisions, and out of General, are as
// before. A refused move writes nothing: the order, its number, job and cost
// rows stay where they were.
const MOVE_SRC = ['turf', 'paving', 'quarry'];
const canUp = l => ['level2', 'level3', 'admin'].includes(l);
/** Moves an order from `d` into General: changes d's orders and General's, and deletes d's orders (level 3 or admin in d itself). */
const mayMoveToGeneral = (L, d) => mayChange(L, d) && mayChange(L, GENERAL) && mayDelete(L, d);
/** Refused by the new rule alone: every other check of the move passes. */
const refusedByRule = (L, d) => mayChange(L, d) && mayChange(L, GENERAL) && !mayDelete(L, d);
/**
 * The page's toast words for a refused move: "Your level" where the login's
 * own role in `d` changes orders, else "Your Purchasing level". It ends "to
 * General", never "out of <division>": a move to another division is still
 * theirs (I4).
 */
const MOVE_REASON = (L, d) => `Moving a ${LABEL[d]} order to General takes level 3 or admin in ${LABEL[d]}. `
  + `${canUp(levelIn(L, d)) ? 'Your level' : 'Your Purchasing level'} can change the order but not move it to General.`;
/** The reject log's rows for an order (what a save carried that was not stored). */
const rejectsOf = id => q('SELECT kind, scope, division, answer, username, via, payload FROM record_tombstone_rejects WHERE company_code = $1 AND record_id = $2 ORDER BY id', [CO, id]);
/** A move card's note on the Undo it has none of, by where it goes. */
const NO_UNDO_BACK = d => `No Undo for a move, and moving it back to General takes level 3 or admin in ${LABEL[d]}.`;
const NO_UNDO_PLAIN = 'No Undo for a move. Moving it back is a new move.';
/** Mathis's words: central purchasing (level 3 or admin through Purchasing) is named as such. */
const MOVE_CARD_REASON = (L, d) => (high(levelIn(L, GENERAL)) && !mayDelete(L, d)
  ? `Central purchasing does not move ${LABEL[d]} orders to General: moving one there takes level 3 or admin in ${LABEL[d]} itself.`
  : `Moving a ${LABEL[d]} order to General takes level 3 or admin in ${LABEL[d]} itself.`);

/** A job in Paving for the orders with cost rows (Turf's is tj1, from setUp). */
async function movesSetUp() {
  const blob = (k, v) => q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)
                            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_paving_projects_index', ['pj1']);
  await blob('fct_paving_project_pj1', { id: 'pj1', 'project-name': 'Birch Lane Lot', 'job-number': '30-201',
    bidItems: [{ cost_code: '03-100', sub_code: '20', description: 'Asphalt Base' }] });
}
const JOB = { turf: { project_id: 'tj1', cost_code: '02-200', sub_code: '10' }, paving: { project_id: 'pj1', cost_code: '03-100', sub_code: '20' } };

/**
 * An order in `d` with one delivery, stored through the page's POST as the
 * platform admin — on a job in Turf and Paving, so the delivery has a cost row
 * on the job (Quarry orders carry no job). Returns the order as stored and
 * its cost row ids.
 */
async function seedWithRow(d) {
  const n = ++seq;
  const po = Object.assign({ id: `${P}mv-${d.slice(0, 3)}-${n}`, po_number: 'PO-' + String(6000 + n), title: 'Screened topsoil ' + n,
    supplier: 'Test Supply Co', status: 'pending', date_created: '2026-12-02', project_id: '', cost_code: '', sub_code: '', notes: '',
    lines: [{ id: `ln-${n}`, invoice_num: 'INV-' + n, date: '2026-12-03', qty: '10', unit_cost: '31', tax: '', employee: '' }] }, JOB[d] || {});
  const r = await page('POST', `/api/purchase-orders?division=${d}`, { purchaseOrder: po }, 'z30.plat');
  if (r.statusCode !== 200 || !r.body || !r.body.ok) throw new Error(`seed ${po.id} failed: ${r.statusCode} ${JSON.stringify(r.body)}`);
  const now = (await list(d)).find(o => o.id === po.id);
  const rowIds = ((now && now.lines) || []).map(l => l.po_row_id).filter(Boolean);
  return { po: now, rowIds };
}
const rowsLeft = async ids => (ids.length ? Number((await q('SELECT count(*)::int AS n FROM daily_tracking WHERE company_code = $1 AND row_id = ANY($2)', [CO, ids]))[0].n) : 0);
/** The order as the Purchase Orders page sends it when its Division is set to General (setDivision): renumbered, no job or codes. */
function movedCopy(po, num) {
  const c = JSON.parse(JSON.stringify(po));
  c.po_number = num || 'PO-0900';
  c.project_id = ''; c.cost_code = ''; c.sub_code = '';
  delete c.splits;
  (c.lines || []).forEach(l => { delete l.split; });
  return c;
}
const MOVE_FIELDS = ['project_id', 'cost_code', 'sub_code', 'po_number'];
/** The page's POST of a move into General: the page since this rule marks it (putBackOnRefusal); a page from before does not. */
const movePost = (from, po, as, marked) => page('POST', `/api/purchase-orders?division=${GENERAL}&from=${from}`,
  Object.assign({ purchaseOrder: movedCopy(po), editedFields: MOVE_FIELDS, editedLineIds: [], editedLineFields: {}, deletedLineIds: [] },
    marked ? { putBackOnRefusal: true } : {}), as);

/** A login of this section's own (not in LOGINS: the other sections stay as they were). */
async function addLogin(u, roles, role) {
  const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                       VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [u, CO, role, JSON.stringify(roles)]))[0].id;
  IDS[u] = id;
  TOKENS[u] = jwt.sign({ userId: id, username: u, name: u, companyCode: CO, role, divisionRoles: roles }, process.env.JWT_SECRET);
  BY_EXTRA[u] = { u, label: u, roles, role, platform: false, divisions: null };
  return id;
}
const BY_EXTRA = {};

async function moveToGeneral() {
  await movesSetUp();

  section('I1. The Purchase Orders page moves a division\'s order to General (POST from=), every login on Turf, Paving and Quarry orders');
  for (const L of Object.values(BY)) {
    for (const d of MOVE_SRC) {
      const { po, rowIds } = await seedWithRow(d);
      const r = await movePost(d, po, L.u, true);
      const inSrc = await stored(d, po.id), inGen = await stored(GENERAL, po.id);
      const rows = await rowsLeft(rowIds);
      const tag = `${L.label}, a ${LABEL[d]} order to General`;
      if (mayMoveToGeneral(L, d)) {
        ok(`(control) ${tag}: moved (200): off the ${LABEL[d]} list, on General's`, r.statusCode === 200 && r.body && r.body.ok && !r.body.refused && !inSrc && inGen,
          { status: r.statusCode, body: r.body && (r.body.error || r.body.detail), inSrc, inGen });
      } else if (refusedByRule(L, d)) {
        ok(`${tag}: refused (403), nothing written: still on the ${LABEL[d]} list, not on General's`, r.statusCode === 403 && inSrc && !inGen,
          { status: r.statusCode, body: r.body, inSrc, inGen });
        ok(`  told why, in words the page's toast shows: level 3 or admin in ${LABEL[d]}`, r.body && r.body.detail === MOVE_REASON(L, d), r.body && r.body.detail);
        ok(`  and where it stays, with the order as stored there (number ${po.po_number}), for the page to put it back`,
          r.body && r.body.moveRefused && r.body.moveRefused.division === d && r.body.moveRefused.purchaseOrder
            && r.body.moveRefused.purchaseOrder.id === po.id && r.body.moveRefused.purchaseOrder.po_number === po.po_number,
          r.body && r.body.moveRefused);
        if (rowIds.length) ok(`  its job cost row stays on ${JOB[d].project_id} (a refused move strips nothing)`, rows === rowIds.length, { rows, rowIds });
        const still = (await list(d)).find(o => o.id === po.id);
        ok('  and the order is unchanged: its number, job and codes as they were', still && still.po_number === po.po_number
          && (still.project_id || '') === (po.project_id || '') && (still.cost_code || '') === (po.cost_code || ''), still);
        // The page since the rule keeps its copy and saves the rest itself.
        ok('(control)   nothing kept in the reject log (the page puts the order back and saves what it still owes)', (await rejectsOf(po.id)).length === 0);
      } else {
        ok(`(control) ${tag}: refused (403) as before, the order kept in ${LABEL[d]}`, r.statusCode === 403 && inSrc && !inGen,
          { status: r.statusCode, body: r.body && r.body.error, inSrc, inGen });
      }
    }
  }

  section('I2. A Purchase Orders page open since before the rule (its POST not marked): answered so it puts the order back');
  for (const L of Object.values(BY)) {
    for (const d of MOVE_SRC) {
      const { po, rowIds } = await seedWithRow(d);
      // A title typed just before General was chosen rides on the move's save.
      const typed = `Washed sand typed by ${L.u} (${d})`;
      const r = await page('POST', `/api/purchase-orders?division=${GENERAL}&from=${d}`, { purchaseOrder: Object.assign(movedCopy(po, 'PO-0907'), { title: typed }),
        editedFields: MOVE_FIELDS.concat(['title']), editedLineIds: [], editedLineFields: {}, deletedLineIds: [] }, L.u);
      const inSrc = await stored(d, po.id), inGen = await stored(GENERAL, po.id);
      const tag = `${L.label}, old page, a ${LABEL[d]} order to General`;
      if (mayMoveToGeneral(L, d)) {
        ok(`(control) ${tag}: moved (200)`, r.statusCode === 200 && r.body && r.body.ok && !r.body.refused && !inSrc && inGen, { status: r.statusCode, inSrc, inGen });
      } else if (refusedByRule(L, d)) {
        // The answer that page puts an order back on: "moved elsewhere
        // meanwhile" to the list it is in — it lets its copy go and reads
        // the lists again, which shows the order where it is stored.
        ok(`${tag}: nothing written, answered as an order living in ${LABEL[d]} (200 moved to ${d}, marked refused, with the reason)`,
          r.statusCode === 200 && r.body && r.body.ok === true && r.body.moved === true && r.body.division === d
            && r.body.refused === true && r.body.detail === MOVE_REASON(L, d) && r.body.poNumber === po.po_number && inSrc && !inGen,
          { status: r.statusCode, body: r.body, inSrc, inGen });
        if (rowIds.length) ok('  its job cost row stays', (await rowsLeft(rowIds)) === rowIds.length);
        // That page lets its copy go: the title typed just before is in no
        // list, so it is kept in the reject log, as the order gate keeps a
        // save of an order moved elsewhere meanwhile — filed under the list
        // it was sent to (General) and, for the change log, ${d}.
        const rj = await rejectsOf(po.id);
        ok(`  what it sent is kept in the reject log: one "moved" row, under General, for the ${LABEL[d]} change log, by ${L.u}, with the typed title`,
          rj.length === 1 && rj[0].kind === 'po' && rj[0].scope === GENERAL && rj[0].division === d && rj[0].answer === 'moved'
            && rj[0].username === L.u && rj[0].via === 'po-save' && rj[0].payload && rj[0].payload.title === typed && rj[0].payload.id === po.id, rj);
        const still = (await list(d)).find(o => o.id === po.id);
        ok('  and the stored order keeps its own title (nothing written)', still && still.title === po.title, still && still.title);
      } else {
        ok(`(control) ${tag}: refused (403) as before`, r.statusCode === 403 && inSrc && !inGen, { status: r.statusCode, inSrc, inGen });
      }
    }
  }

  section('I3. The two steps the review found: move to General, then delete there — the delete finds nothing to take');
  for (const [u, d] of [['z30.buy3', 'turf'], ['z30.buyA', 'paving'], ['z30.t2p3', 'turf'], ['z30.coTP', 'quarry'], ['z30.coLd', 'paving']]) {
    const L = BY[u];
    const { po, rowIds } = await seedWithRow(d);
    const mv = await movePost(d, po, u, true);
    const del = await page('DELETE', `/api/purchase-orders?division=${GENERAL}&id=${encodeURIComponent(po.id)}`, null, u);
    ok(`${L.label}: a ${LABEL[d]} order — the move is refused (403), the General delete then takes nothing, and the order is still on the ${LABEL[d]} list${rowIds.length ? ' with its cost row' : ''}`,
      mv.statusCode === 403 && del.statusCode === 200 && del.body && del.body.found === false && await stored(d, po.id)
        && !(await stored(GENERAL, po.id)) && (await rowsLeft(rowIds)) === rowIds.length,
      { move: mv.statusCode, del: [del.statusCode, del.body], rows: await rowsLeft(rowIds) });
  }
  {
    // A Purchasing level 2 move alone took the job's cost rows off before.
    const { po, rowIds } = await seedWithRow('turf');
    const mv = await movePost('turf', po, 'z30.buy2', true);
    ok('Purchasing L2: a Turf order with a delivery — the move is refused (403), and the job keeps the delivery\'s cost row',
      mv.statusCode === 403 && rowIds.length === 1 && (await rowsLeft(rowIds)) === 1 && await stored('turf', po.id), { move: mv.statusCode, rows: await rowsLeft(rowIds) });
  }

  // Central purchasing's moves between divisions, and the move then delete
  // through another division that was open here, are section J's (the
  // owner's call of 2027-01-01, B2).
  section('I4. A division\'s own logins between divisions, and out of General, as before (and a delete level 3 or admin in the division keeps)');
  {
    const { po } = await seedWithRow('turf');
    const r = await page('POST', `/api/purchase-orders?division=paving&from=turf`, { purchaseOrder: movedCopy(po, 'PO-0903'), editedFields: MOVE_FIELDS }, 'z30.t2p3');
    ok('(control) Turf L2 + Purchasing L3 moves a Turf order to Paving (200)', r.statusCode === 200 && await stored('paving', po.id), [r.statusCode, r.body && r.body.error]);
  }
  {
    const g = await seed(GENERAL);
    const now = (await list(GENERAL)).find(o => o.id === g.id);
    const r = await page('POST', `/api/purchase-orders?division=turf&from=${GENERAL}`, { purchaseOrder: Object.assign({}, now, { po_number: 'PO-0904' }), editedFields: ['po_number'] }, 'z30.buy3');
    ok('(control) Purchasing L3 moves a General order into Turf (200): out of General stays open', r.statusCode === 200 && await stored('turf', g.id) && !(await stored(GENERAL, g.id)), [r.statusCode, r.body && r.body.error]);
  }
  {
    // Level 3 or admin in the division itself may take its order to General.
    const { po } = await seedWithRow('turf');
    const r = await movePost('turf', po, 'z30.coTP', true);
    ok('(control) company admin with Turf admin moves a Turf order to General (200)', r.statusCode === 200 && await stored(GENERAL, po.id), [r.statusCode, r.body && r.body.error]);
  }

  section('I5. Mathis\'s move card (po.move) to General: proposed and confirmed, every login on Turf, Paving and Quarry orders');
  for (const L of Object.values(BY)) {
    for (const d of MOVE_SRC) {
      const { po, rowIds } = await seedWithRow(d);
      const p = await propose(L.u, 'propose_purchase_order_change', { division: d, po: po.po_number, move_to_division: GENERAL },
        `move ${po.po_number} from ${d} to general`);
      const tag = `${L.label}, card moving a ${LABEL[d]} order to General`;
      if (mayMoveToGeneral(L, d)) {
        const c = p.card ? await confirm(L.u, p.card) : null;
        ok(`(control) ${tag}: made, and its confirm moves it`, p.card && p.card.kind === 'po.move' && c && c.statusCode === 200 && c.body.card
          && c.body.card.status === 'done' && await stored(GENERAL, po.id) && !(await stored(d, po.id)),
          { error: p.error, status: c && c.statusCode, card: c && c.body && c.body.card && c.body.card.status });
      } else if (refusedByRule(L, d)) {
        ok(`${tag}: refused, nothing proposed, the order kept in ${LABEL[d]}`, !p.card && await stored(d, po.id) && !(await stored(GENERAL, po.id))
          && (await rowsLeft(rowIds)) === rowIds.length, p.card ? p.card.kind : p.error);
        ok('  saying who does move it there', typeof p.error === 'string' && p.error.includes(MOVE_CARD_REASON(L, d)), p.error);
      } else {
        ok(`(control) ${tag}: refused, nothing proposed`, !p.card && await stored(d, po.id), p.card ? p.card.kind : p.error);
      }
    }
  }
  {
    // Proposed while the login held Turf level 3, confirmed after it was
    // lowered to level 2 (roles are read per request): refused at the confirm.
    await addLogin('z30.t3p3m', { turf: 'level3', purchase_orders: 'level3' }, 'level3');
    const { po, rowIds } = await seedWithRow('turf');
    const p = await propose('z30.t3p3m', 'propose_purchase_order_change', { division: 'turf', po: po.po_number, move_to_division: GENERAL },
      `move ${po.po_number} from turf to general`);
    ok('(control) Turf L3 + Purchasing L3: the move card to General is made', p.card && p.card.kind === 'po.move', p.error);
    await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify({ turf: 'level2', purchase_orders: 'level3' }), IDS['z30.t3p3m']]);
    const c = p.card ? await confirm('z30.t3p3m', p.card) : null;
    ok('  confirmed after its Turf level went to 2: refused (403), the card says central purchasing does not move Turf orders to General',
      c && c.statusCode === 403 && c.body.card && c.body.card.status === 'refused'
        && String(c.body.card.result && c.body.card.result.message || c.body.error || '').includes('Central purchasing does not move Turf Management orders to General'),
      c && [c.statusCode, c.body && c.body.card && c.body.card.status, c.body && c.body.error]);
    ok('  and the order is still on the Turf list with its cost row', await stored('turf', po.id) && !(await stored(GENERAL, po.id)) && (await rowsLeft(rowIds)) === rowIds.length);
  }
  {
    // The handler's own answer to a Mathis call (req.mathis set in-process):
    // the 403, never the old page's "moved" answer — whatever policy said.
    const { po } = await seedWithRow('turf');
    const r = await page('POST', `/api/purchase-orders?division=${GENERAL}&from=turf`, { purchaseOrder: movedCopy(po), editedFields: MOVE_FIELDS }, 'z30.buy3', {});
    ok('a move to General confirmed from a card (req.mathis) by Purchasing L3: the handler refuses it too (403, with the reason)',
      r.statusCode === 403 && r.body && r.body.detail === MOVE_REASON(BY['z30.buy3'], 'turf') && await stored('turf', po.id), [r.statusCode, r.body]);
  }
  {
    // Central purchasing's card between divisions is section J's (B2).
    const { po } = await seedWithRow('turf');
    const p = await propose('z30.coTP', 'propose_purchase_order_change', { division: 'turf', po: po.po_number, move_to_division: 'paving' },
      `move ${po.po_number} from turf to paving`);
    const c = p.card ? await confirm('z30.coTP', p.card) : null;
    ok('(control) company admin with Turf and Paving admin: a card moving a Turf order to Paving is made and lands', p.card && c && c.statusCode === 200 && await stored('paving', po.id), p.error || (c && c.body && c.body.card && c.body.card.status));
    const undo = c && c.body.card && c.body.card.result && c.body.card.result.undo;
    ok('(control)   between divisions, its card and result keep "Moving it back is a new move" (moving it back is still theirs)',
      p.card && (p.card.notes || []).includes(NO_UNDO_PLAIN) && undo && undo.note === NO_UNDO_PLAIN, { notes: p.card && p.card.notes, undo });
  }

  section('I6. Undo: a move has none, so no Undo moves an order back into General');
  {
    const g = await seed(GENERAL);
    const p = await propose('z30.buy3', 'propose_purchase_order_change', { division: GENERAL, po: g.po_number, move_to_division: 'turf' },
      `move ${g.po_number} from general to turf`);
    ok('(control) Purchasing L3: a card moving a General order into Turf is made', p.card && p.card.kind === 'po.move', p.error);
    const c = p.card ? await confirm('z30.buy3', p.card) : null;
    ok('(control)   and lands: the order is on the Turf list', c && c.statusCode === 200 && await stored('turf', g.id), c && c.body && c.body.card && c.body.card.status);
    // What its card and Undo say (it may not move the order out of Turf at
    // all, since B2) is section J6's.
    const u = p.card ? await act({ op: 'undo', id: p.card.id, thread: p.thread }, 'z30.buy3') : null;
    ok('(control)   an Undo asked anyway is refused (409), nothing moved', u && u.statusCode === 409 && await stored('turf', g.id) && !(await stored(GENERAL, g.id)), u && [u.statusCode, u.body && u.body.error]);
    // Moving it back is a new move, of what is now a Turf order.
    const now = (await list('turf')).find(o => o.id === g.id);
    const back = await propose('z30.buy3', 'propose_purchase_order_change', { division: 'turf', po: now.po_number, move_to_division: GENERAL },
      `move ${now.po_number} from turf to general`);
    ok('  moving it back to General is a new move of a Turf order: refused for central purchasing, nothing proposed',
      !back.card && typeof back.error === 'string' && back.error.includes(MOVE_CARD_REASON(BY['z30.buy3'], 'turf')) && await stored('turf', g.id), back.card ? back.card.kind : back.error);
  }
  {
    // Level 3 or admin in Turf itself may move it back: the card says so plainly.
    const g = await seed(GENERAL);
    const p = await propose('z30.coTP', 'propose_purchase_order_change', { division: GENERAL, po: g.po_number, move_to_division: 'turf' },
      `move ${g.po_number} from general to turf`);
    const c = p.card ? await confirm('z30.coTP', p.card) : null;
    const undo = c && c.body.card && c.body.card.result && c.body.card.result.undo;
    ok('(control) company admin with Turf admin: a General order moved into Turf keeps "Moving it back is a new move" on its card and result',
      p.card && (p.card.notes || []).includes(NO_UNDO_PLAIN) && c && c.statusCode === 200 && undo && undo.note === NO_UNDO_PLAIN && await stored('turf', g.id),
      { error: p.error, notes: p.card && p.card.notes, undo });
  }

  section('I7. Other ways a division\'s order might leave for General — each takes nothing from the division');
  {
    // a) The General list's whole-list save naming a Turf order's id (with
    //    its delivery and cost-row link): not stored on General (it lives in
    //    Turf), and a delete there then finds nothing. Turf keeps the order.
    const { po, rowIds } = await seedWithRow('turf');
    const g = await page('GET', `/api/purchase-orders?division=${GENERAL}`, null, 'z30.buy3');
    const sent = (g.body.purchaseOrders || []).concat([movedCopy(po, po.po_number)]);
    const put = await page('PUT', `/api/purchase-orders?division=${GENERAL}`, { purchaseOrders: sent, editedFields: {}, editedLineFields: {},
      deletedLineIds: {}, deletedOrderIds: [], baseUpdatedAt: g.body.updatedAt }, 'z30.buy3');
    const del = await page('DELETE', `/api/purchase-orders?division=${GENERAL}&id=${encodeURIComponent(po.id)}`, null, 'z30.buy3');
    ok('(control) Purchasing L3: the General list\'s save naming a Turf order\'s id does not put it on General; a General delete then takes nothing; Turf keeps it with its cost row',
      put.statusCode === 200 && del.statusCode === 200 && del.body.found === false && await stored('turf', po.id) && !(await stored(GENERAL, po.id))
        && (await rowsLeft(rowIds)) === rowIds.length, { put: [put.statusCode, put.body && put.body.error], del: [del.statusCode, del.body], rows: await rowsLeft(rowIds) });
  }
  {
    // b) A POST into General with no `from`, naming a Turf order's id: answered
    //    as an order living in Turf, nothing written.
    const { po, rowIds } = await seedWithRow('turf');
    const r = await page('POST', `/api/purchase-orders?division=${GENERAL}`, { purchaseOrder: movedCopy(po, po.po_number), editedFields: MOVE_FIELDS }, 'z30.buy3');
    ok('(control) Purchasing L3: a save into General with no `from`, naming a Turf order\'s id, is answered "moved" to Turf; nothing written on General; Turf keeps the order and its cost row',
      r.statusCode === 200 && r.body.moved === true && r.body.division === 'turf' && !(await stored(GENERAL, po.id)) && await stored('turf', po.id)
        && (await rowsLeft(rowIds)) === rowIds.length, r.body);
  }
  {
    // c) The same with the order's mirror row gone (what (b) reads): a General
    //    copy under the same id can then be stored, and deleted — but the Turf
    //    order, and its cost row on the Turf job, are not touched by either.
    const { po, rowIds } = await seedWithRow('turf');
    await q('DELETE FROM po_deliveries WHERE company_code = $1 AND po_id = $2', [CO, po.id]);
    await q('DELETE FROM purchase_orders WHERE company_code = $1 AND id = $2', [CO, po.id]);
    const r = await page('POST', `/api/purchase-orders?division=${GENERAL}`, { purchaseOrder: movedCopy(po, 'PO-0906'), editedFields: MOVE_FIELDS }, 'z30.buy3');
    const del = await page('DELETE', `/api/purchase-orders?division=${GENERAL}&id=${encodeURIComponent(po.id)}`, null, 'z30.buy3');
    const turfNow = (await list('turf')).find(o => o.id === po.id);
    ok('(control) with its mirror row gone, a same-id General copy saved and deleted by Purchasing L3 leaves the Turf order, its delivery and its cost row as they were',
      [200].includes(r.statusCode) && del.statusCode === 200 && turfNow && turfNow.po_number === po.po_number && (turfNow.lines || []).length === 1
        && (await rowsLeft(rowIds)) === rowIds.length, { post: [r.statusCode, r.body && (r.body.moved || r.body.ok)], del: [del.statusCode, del.body], turf: Boolean(turfNow), rows: await rowsLeft(rowIds) });
    // d) ...and bringing that General copy back (Mathis's restore, General is
    //    purchasing's own) does not put a second copy beside the Turf order.
    const p = await propose('z30.buy3', 'propose_purchase_order_restore', { division: GENERAL, po: 'PO-0906' }, 'restore PO-0906 in general');
    const c = p.card ? await confirm('z30.buy3', p.card) : null;
    ok('(control)   a restore of that General copy does not bring a second copy back beside the Turf order',
      !(await stored(GENERAL, po.id)) && await stored('turf', po.id), { error: p.error, card: p.card && p.card.kind, status: c && c.statusCode, cardStatus: c && c.body && c.body.card && c.body.card.status });
  }
  {
    // e) A move into General naming the wrong list as the one it leaves: a
    //    list the caller may delete in (Paving, level 3 there) for an order
    //    that lives in Turf, or General itself — neither stores it in General.
    await addLogin('z30.p3b3', { paving: 'level3', purchase_orders: 'level3' }, 'level3');
    const { po, rowIds } = await seedWithRow('turf');
    const viaPaving = await page('POST', `/api/purchase-orders?division=${GENERAL}&from=paving`, { purchaseOrder: movedCopy(po), editedFields: MOVE_FIELDS, putBackOnRefusal: true }, 'z30.p3b3');
    const viaGeneral = await page('POST', `/api/purchase-orders?division=${GENERAL}&from=${GENERAL}`, { purchaseOrder: movedCopy(po), editedFields: MOVE_FIELDS, putBackOnRefusal: true }, 'z30.buy3');
    ok('(control) a move into General saying it leaves Paving (Paving L3 + Purchasing L3) or General (Purchasing L3), of an order that lives in Turf: not stored in General; Turf keeps it and its cost row',
      !(await stored(GENERAL, po.id)) && await stored('turf', po.id) && (await rowsLeft(rowIds)) === rowIds.length,
      { viaPaving: [viaPaving.statusCode, viaPaving.body && (viaPaving.body.moved ? 'moved ' + viaPaving.body.division : viaPaving.body.error)],
        viaGeneral: [viaGeneral.statusCode, viaGeneral.body && (viaGeneral.body.moved ? 'moved ' + viaGeneral.body.division : viaGeneral.body.error)] });
  }
  {
    // f) A change of job inside Turf is no way out of Turf.
    const { po } = await seedWithRow('turf');
    const r = await page('POST', `/api/purchase-orders?division=turf`, { purchaseOrder: Object.assign({}, po, { project_id: '', cost_code: '', sub_code: '' }),
      editedFields: ['project_id', 'cost_code', 'sub_code'] }, 'z30.buy3');
    const del = await page('DELETE', `/api/purchase-orders?division=turf&id=${encodeURIComponent(po.id)}`, null, 'z30.buy3');
    ok('(control) Purchasing L3 takes a Turf order off its job (200): still a Turf order, whose delete is refused (403)',
      r.statusCode === 200 && del.statusCode === 403 && await stored('turf', po.id), [r.statusCode, del.statusCode]);
  }
}

// ── J. Moves out of a division into ANOTHER division (B2) ───────────────────
// The owner's call of 2027-01-01 ("Use recommendations", review findings
// RB1/RB2 of the move-to-General rule): a login that reaches a division's
// orders only through its Purchasing role (central purchasing, at any
// Purchasing level) and holds level 3 or admin in another division could
// move the order there and delete it; a Purchasing level 2 move alone took
// the job's cost rows off. Now a move out of a division into another one
// takes level 3 or admin in the division it leaves for such a login — on the
// page's POST, Mathis's po.move (propose and confirm) and the page's Division
// select. A login whose own role in that division changes orders (level 2 and
// up) moves them as before; out of General into a division, as before. A
// refused move writes nothing: the order, its number, job and cost rows stay
// where they were. Checks marked (control) pass on 76923dba too.
const J_SRC = ['turf', 'paving', 'quarry', GENERAL];
const J_WORD = { turf: 'turf', paving: 'paving', kiewit: 'pinetree', mansio: 'mansio', quarry: 'quarry', purchase_orders: 'general' };
/** The login's own role in `d` changes orders (level 2 and up). */
const ownUp = (L, d) => canUp(levelIn(L, d));
/** May move an order out of `s` into another division: out of General, as before; out of a division, with its own role there at level 2 and up. */
const mayMoveOutOf = (L, s) => s === GENERAL || ownUp(L, s);
/** Moves an order from `s` into the division `t`: changes s's orders and t's, and may move it out of s. */
const mayMoveBetween = (L, s, t) => mayChange(L, s) && mayChange(L, t) && mayMoveOutOf(L, s);
/** Refused by the new rule alone: every other check of the move passes. */
const refusedByB2 = (L, s, t) => s !== GENERAL && t !== GENERAL && mayChange(L, s) && mayChange(L, t) && !ownUp(L, s);
/** The page's toast words for a refused move between divisions (always a Purchasing level: an own level 2 moves it). */
const B2_REASON = (s, t) => `Moving a ${LABEL[s]} order to ${LABEL[t]} takes level 3 or admin in ${LABEL[s]}. `
  + `Your Purchasing level can change the order but not move it out of ${LABEL[s]}.`;
/** Mathis's words: central purchasing (level 3 or admin through Purchasing) is named as such. */
const B2_CARD_REASON = (L, s, t) => (high(levelIn(L, GENERAL))
  ? `Central purchasing does not move ${LABEL[s]} orders to ${LABEL[t]}: moving one out of ${LABEL[s]} takes level 3 or admin in ${LABEL[s]} itself.`
  : `Moving a ${LABEL[s]} order to ${LABEL[t]} takes level 3 or admin in ${LABEL[s]} itself.`);
/** A move card's note on the Undo it has none of, when the reader may not move the order out of where it lands. */
const NO_UNDO_OUT = d => `No Undo for a move, and moving it out of ${LABEL[d]} takes level 3 or admin in ${LABEL[d]}.`;
/** The page's POST of a move from `s` into `t`, the way setDivision sends it. */
const moveTo = (s, t, po, as, marked, extra) => page('POST', `/api/purchase-orders?division=${t}&from=${s}`,
  Object.assign({ purchaseOrder: Object.assign(movedCopy(po, 'PO-0910'), extra || {}), editedFields: MOVE_FIELDS.concat(extra ? Object.keys(extra) : []),
    editedLineIds: [], editedLineFields: {}, deletedLineIds: [] }, marked ? { putBackOnRefusal: true } : {}), as);

/** This section's own logins (not in LOGINS, so the other sections stay as they were). */
const J_LOGINS = [
  ['z30.j.p3b3',   'Paving L3 + Purchasing L3',             { paving: 'level3', purchase_orders: 'level3' }, 'level3'],
  ['z30.j.k3b2',   'Kiewit L3 + Purchasing L2',             { kiewit: 'level3', purchase_orders: 'level2' }, 'level3'],
  ['z30.j.t1p3',   'Turf L1 + Purchasing L3',               { turf: 'level1', purchase_orders: 'level3' },   'level1'],
  ['z30.j.q3b3',   'Quarry L3 + Purchasing L3',             { quarry: 'level3', purchase_orders: 'level3' }, 'level3'],
  // The case the owner left as it is (a division's own level 2 moves its
  // orders as before), pinned in J4 so it stays visible.
  ['z30.j.t2v3',   'Turf L2 + Paving L3 (no Purchasing)',   { turf: 'level2', paving: 'level3' },            'level2'],
];
async function jLogins() {
  for (const [u, label, roles, role] of J_LOGINS) {
    await addLogin(u, roles, role);
    BY_EXTRA[u].label = label;
  }
  return Object.values(BY).concat(J_LOGINS.map(([u]) => BY_EXTRA[u]));
}
const targetsOf = s => SOURCES.filter(t => t !== s);

async function movesOut() {
  const ALL_L = await jLogins();

  section('J1. The Purchase Orders page moves an order out of a division into another (POST from=), every login on Turf, Paving, Quarry and General orders, into every other division');
  for (const L of ALL_L) {
    for (const s of J_SRC) {
      for (const t of targetsOf(s)) {
        const { po, rowIds } = await seedWithRow(s);
        const r = await moveTo(s, t, po, L.u, true);
        const inSrc = await stored(s, po.id), inTgt = await stored(t, po.id);
        const tag = `${L.label}, a ${LABEL[s]} order to ${LABEL[t]}`;
        if (mayMoveBetween(L, s, t)) {
          ok(`(control) ${tag}: moved (200): off the ${LABEL[s]} list, on ${LABEL[t]}'s`, r.statusCode === 200 && r.body && r.body.ok && !r.body.refused && !r.body.moved && !inSrc && inTgt,
            { status: r.statusCode, body: r.body && (r.body.error || r.body.detail), inSrc, inTgt });
        } else if (refusedByB2(L, s, t)) {
          ok(`${tag}: refused (403), nothing written: still on the ${LABEL[s]} list, not on ${LABEL[t]}'s`, r.statusCode === 403 && inSrc && !inTgt,
            { status: r.statusCode, body: r.body, inSrc, inTgt });
          ok(`  told why, in words the page's toast shows: level 3 or admin in ${LABEL[s]}`, r.body && r.body.detail === B2_REASON(s, t), r.body && r.body.detail);
          ok(`  and where it stays and where the move was for, with the order as stored there (number ${po.po_number}), for the page to put it back`,
            r.body && r.body.moveRefused && r.body.moveRefused.division === s && r.body.moveRefused.to === t && r.body.moveRefused.purchaseOrder
              && r.body.moveRefused.purchaseOrder.id === po.id && r.body.moveRefused.purchaseOrder.po_number === po.po_number,
            r.body && r.body.moveRefused);
          if (rowIds.length) ok(`  its job cost row stays on ${JOB[s].project_id} (a refused move strips nothing)`, (await rowsLeft(rowIds)) === rowIds.length, { rows: await rowsLeft(rowIds), rowIds });
          const still = (await list(s)).find(o => o.id === po.id);
          ok('  and the order is unchanged: its number, job and codes as they were', still && still.po_number === po.po_number
            && (still.project_id || '') === (po.project_id || '') && (still.cost_code || '') === (po.cost_code || '') && (still.sub_code || '') === (po.sub_code || ''), still);
          ok('(control)   nothing kept in the reject log (the page puts the order back and saves what it still owes)', (await rejectsOf(po.id)).length === 0);
        } else {
          ok(`(control) ${tag}: refused (403) as before, the order kept in ${LABEL[s]}`, r.statusCode === 403 && inSrc && !inTgt,
            { status: r.statusCode, body: r.body && (r.body.error || r.body.detail), inSrc, inTgt });
        }
      }
    }
  }

  section('J2. A Purchase Orders page open since before the rule (its POST not marked): answered so it puts the order back');
  for (const L of ALL_L) {
    for (const s of J_SRC) {
      for (const t of targetsOf(s)) {
        if (!refusedByB2(L, s, t)) continue;
        const { po, rowIds } = await seedWithRow(s);
        // A title typed just before the division was chosen rides on the move's save.
        const typed = `Pea gravel typed by ${L.u} (${s} to ${t})`;
        const r = await moveTo(s, t, po, L.u, false, { title: typed });
        const inSrc = await stored(s, po.id), inTgt = await stored(t, po.id);
        const tag = `${L.label}, old page, a ${LABEL[s]} order to ${LABEL[t]}`;
        ok(`${tag}: nothing written, answered as an order living in ${LABEL[s]} (200 moved to ${s}, marked refused, with the reason and its number)`,
          r.statusCode === 200 && r.body && r.body.ok === true && r.body.moved === true && r.body.division === s
            && r.body.refused === true && r.body.detail === B2_REASON(s, t) && r.body.poNumber === po.po_number && inSrc && !inTgt,
          { status: r.statusCode, body: r.body, inSrc, inTgt });
        if (rowIds.length) ok('  its job cost row stays', (await rowsLeft(rowIds)) === rowIds.length);
        const rj = await rejectsOf(po.id);
        ok(`  what it sent is kept in the reject log: one "moved" row, under ${LABEL[t]} (the list it was sent to), for the ${LABEL[s]} change log, by ${L.u}, with the typed title`,
          rj.length === 1 && rj[0].kind === 'po' && rj[0].scope === t && rj[0].division === s && rj[0].answer === 'moved'
            && rj[0].username === L.u && rj[0].via === 'po-save' && rj[0].payload && rj[0].payload.title === typed && rj[0].payload.id === po.id, rj);
        const still = (await list(s)).find(o => o.id === po.id);
        ok('  and the stored order keeps its own title and number', still && still.title === po.title && still.po_number === po.po_number, still && [still.title, still.po_number]);
      }
    }
  }

  section('J3. The two steps the review found: move into a division the login deletes in, then delete there — the delete finds nothing to take');
  const twoSteps = [
    ['z30.j.p3b3', 'turf', 'paving'], ['z30.j.p3b3', 'quarry', 'paving'], ['z30.j.k3b2', 'turf', 'kiewit'], ['z30.j.q3b3', 'paving', 'quarry'],
    ['z30.coTP', 'quarry', 'turf'], ['z30.coTP', 'quarry', 'paving'], ['z30.coLd', 'paving', 'turf'], ['z30.j.q3b3', 'turf', 'quarry'],
  ];
  const who = u => BY[u] || BY_EXTRA[u];
  for (const [u, s, t] of twoSteps) {
    const L = who(u);
    if (!refusedByB2(L, s, t)) { ok(`(setup) ${L.label}: ${s} to ${t} is a move the rule refuses`, false); continue; }
    const { po, rowIds } = await seedWithRow(s);
    const mv = await moveTo(s, t, po, u, true);
    const del = await page('DELETE', `/api/purchase-orders?division=${t}&id=${encodeURIComponent(po.id)}`, null, u);
    ok(`${L.label}: a ${LABEL[s]} order — the move to ${LABEL[t]} is refused (403), the ${LABEL[t]} delete then takes nothing, and the order is still on the ${LABEL[s]} list${rowIds.length ? ' with its cost row' : ''}`,
      mv.statusCode === 403 && del.statusCode === 200 && del.body && del.body.found === false && await stored(s, po.id)
        && !(await stored(t, po.id)) && (await rowsLeft(rowIds)) === rowIds.length,
      { move: [mv.statusCode, mv.body && mv.body.detail], del: [del.statusCode, del.body], rows: await rowsLeft(rowIds) });
  }
  {
    // ...and through General: Turf into Paving (refused), then Paving into
    // General (the login holds Paving level 3, so B1 lets that one through):
    // the order never left Turf, so there is nothing in Paving to move on.
    const { po, rowIds } = await seedWithRow('turf');
    const a = await moveTo('turf', 'paving', po, 'z30.j.p3b3', true);
    const b = await page('POST', `/api/purchase-orders?division=${GENERAL}&from=paving`, { purchaseOrder: movedCopy(po, 'PO-0911'), editedFields: MOVE_FIELDS, putBackOnRefusal: true }, 'z30.j.p3b3');
    const del = await page('DELETE', `/api/purchase-orders?division=${GENERAL}&id=${encodeURIComponent(po.id)}`, null, 'z30.j.p3b3');
    ok('Paving L3 + Purchasing L3: Turf into Paving is refused (403); Paving into General then stores nothing, the General delete takes nothing, and Turf keeps the order and its cost row',
      a.statusCode === 403 && !(await stored(GENERAL, po.id)) && !(await stored('paving', po.id)) && del.body && del.body.found === false
        && await stored('turf', po.id) && (await rowsLeft(rowIds)) === rowIds.length,
      { a: a.statusCode, b: [b.statusCode, b.body && (b.body.moved ? 'moved ' + b.body.division : b.body.error)], del: del.body, rows: await rowsLeft(rowIds) });
  }
  for (const [s, t] of [['turf', 'quarry'], ['paving', 'quarry'], ['turf', 'kiewit']]) {
    // A Purchasing level 2 move alone took the job's cost rows off before.
    const { po, rowIds } = await seedWithRow(s);
    const mv = await moveTo(s, t, po, 'z30.buy2', true);
    ok(`Purchasing L2: a ${LABEL[s]} order with a delivery to ${LABEL[t]} — the move is refused (403), and ${rowIds.length ? 'the job keeps the delivery\'s cost row' : 'the order stays'}`,
      mv.statusCode === 403 && (await rowsLeft(rowIds)) === rowIds.length && rowIds.length === (JOB[s] ? 1 : 0) && await stored(s, po.id) && !(await stored(t, po.id)),
      { move: mv.statusCode, rows: await rowsLeft(rowIds) });
  }
  // A level 1 or sales role in the division changes no orders itself, so it
  // counts as reaching the division through Purchasing (the PR's reading of
  // "only through Purchasing"). Otherwise Turf level 1 or sales + Paving
  // level 3 + Purchasing level 3 would keep the two steps open.
  await addLogin('z30.j.t1v3b3', { turf: 'level1', paving: 'level3', purchase_orders: 'level3' }, 'level1');
  await addLogin('z30.j.tsv3b3', { turf: 'sales', paving: 'level3', purchase_orders: 'level3' }, 'level1');
  for (const [u, label] of [['z30.j.t1v3b3', 'Turf L1 + Paving L3 + Purchasing L3'], ['z30.j.tsv3b3', 'Turf sales + Paving L3 + Purchasing L3']]) {
    const { po, rowIds } = await seedWithRow('turf');
    const mv = await moveTo('turf', 'paving', po, u, true);
    const del = await page('DELETE', `/api/purchase-orders?division=paving&id=${encodeURIComponent(po.id)}`, null, u);
    ok(`${label}: a Turf Management order — the move to Paving is refused (403) with the reason, the Paving delete then takes nothing, and Turf keeps the order and its cost row`,
      mv.statusCode === 403 && mv.body && mv.body.detail === B2_REASON('turf', 'paving') && del.statusCode === 200 && del.body && del.body.found === false
        && await stored('turf', po.id) && !(await stored('paving', po.id)) && (await rowsLeft(rowIds)) === rowIds.length && rowIds.length === 1,
      { move: [mv.statusCode, mv.body && mv.body.detail], del: [del.statusCode, del.body], rows: await rowsLeft(rowIds) });
    const p = await propose(u, 'propose_purchase_order_change', { division: 'turf', po: po.po_number, move_to_division: 'paving' },
      `move ${po.po_number} from turf to paving`);
    ok(`  ${label}, Mathis: no card moving it to Paving; the order stays in Turf`, !p.card && await stored('turf', po.id) && !(await stored('paving', po.id)),
      p.card ? p.card.kind : p.error);
  }
  {
    // Mathis's two steps: the move card is refused, and a delete card in
    // Paving then finds no such order there.
    const { po, rowIds } = await seedWithRow('turf');
    const p = await propose('z30.j.p3b3', 'propose_purchase_order_change', { division: 'turf', po: po.po_number, move_to_division: 'paving' },
      `move ${po.po_number} from turf to paving`);
    const d = await propose('z30.j.p3b3', 'propose_purchase_order_delete', { division: 'paving', po: po.po_number }, `delete ${po.po_number} in paving`);
    const dc = d.card ? await confirm('z30.j.p3b3', d.card, { confirmText: po.po_number }) : null;
    ok('Paving L3 + Purchasing L3, Mathis: the card moving a Turf order to Paving is refused; a delete card in Paving then takes nothing; Turf keeps the order and its cost row',
      !p.card && await stored('turf', po.id) && !(await stored('paving', po.id)) && (await rowsLeft(rowIds)) === rowIds.length,
      { move: p.card ? p.card.kind : p.error, del: d.card ? [d.card.kind, dc && dc.statusCode] : d.error, rows: await rowsLeft(rowIds) });
  }

  section('J4. A division\'s own logins, moves out of General, and platform and company admins: as before');
  for (const [u, s, t] of [['z30.t2p3', 'turf', 'quarry'], ['z30.coA', 'turf', 'mansio'], ['z30.coL', 'paving', 'kiewit'], ['z30.plat', 'quarry', 'paving'],
                           ['z30.coTP', 'turf', 'paving'], ['z30.buy3', GENERAL, 'paving'], ['z30.buy2', GENERAL, 'quarry'], ['z30.j.t1p3', GENERAL, 'turf']]) {
    const L = who(u);
    const { po } = await seedWithRow(s);
    const r = await moveTo(s, t, po, u, true);
    ok(`(control) ${L.label}: a ${LABEL[s]} order moved to ${LABEL[t]} (200)`, r.statusCode === 200 && !(await stored(s, po.id)) && await stored(t, po.id),
      [r.statusCode, r.body && (r.body.error || r.body.detail)]);
  }
  {
    // Left as it is by the owner's call: a division's own level 2 (Turf L2)
    // holding level 3 in another division (Paving) moves a Turf order there
    // and deletes it there. Pinned so it stays visible.
    const { po, rowIds } = await seedWithRow('turf');
    const mv = await moveTo('turf', 'paving', po, 'z30.j.t2v3', true);
    const del = await page('DELETE', `/api/purchase-orders?division=paving&id=${encodeURIComponent(po.id)}`, null, 'z30.j.t2v3');
    ok('(control, left as it is) Turf L2 + Paving L3 (no Purchasing): moves a Turf order into Paving and deletes it there; the Turf cost row goes with it',
      mv.statusCode === 200 && del.statusCode === 200 && !(await stored('turf', po.id)) && !(await stored('paving', po.id)) && (await rowsLeft(rowIds)) === 0,
      [mv.statusCode, del.statusCode, await rowsLeft(rowIds)]);
  }

  section('J5. Mathis\'s move card (po.move) between divisions: proposed and confirmed, every login on Turf, Paving, Quarry and General orders, into every other division');
  for (const L of ALL_L) {
    for (const s of J_SRC) {
      for (const t of targetsOf(s)) {
        const { po, rowIds } = await seedWithRow(s);
        const p = await propose(L.u, 'propose_purchase_order_change', { division: s, po: po.po_number, move_to_division: t },
          `move ${po.po_number} from ${J_WORD[s]} to ${J_WORD[t]}`);
        const tag = `${L.label}, card moving a ${LABEL[s]} order to ${LABEL[t]}`;
        if (mayMoveBetween(L, s, t)) {
          const c = p.card ? await confirm(L.u, p.card) : null;
          ok(`(control) ${tag}: made, and its confirm moves it`, p.card && p.card.kind === 'po.move' && c && c.statusCode === 200 && c.body.card
            && c.body.card.status === 'done' && await stored(t, po.id) && !(await stored(s, po.id)),
            { error: p.error, status: c && c.statusCode, card: c && c.body && c.body.card && (c.body.card.result && c.body.card.result.message || c.body.card.status) });
        } else if (refusedByB2(L, s, t)) {
          ok(`${tag}: refused, nothing proposed, the order kept in ${LABEL[s]}${rowIds.length ? ' with its cost row' : ''}`, !p.card && await stored(s, po.id) && !(await stored(t, po.id))
            && (await rowsLeft(rowIds)) === rowIds.length, p.card ? p.card.kind : p.error);
          ok('  saying who does move it out', typeof p.error === 'string' && p.error.includes(B2_CARD_REASON(L, s, t)), p.error);
        } else {
          ok(`(control) ${tag}: refused, nothing proposed`, !p.card && await stored(s, po.id) && !(await stored(t, po.id)), p.card ? p.card.kind : p.error);
        }
      }
    }
  }
  {
    // Proposed while the login held Turf level 2 (its own role moves Turf
    // orders), confirmed after its Turf role was taken away (roles are read
    // per request): it now reaches Turf only through Purchasing, so the
    // confirm is refused.
    await addLogin('z30.j.t2p3m', { turf: 'level2', purchase_orders: 'level3' }, 'level2');
    const { po, rowIds } = await seedWithRow('turf');
    const p = await propose('z30.j.t2p3m', 'propose_purchase_order_change', { division: 'turf', po: po.po_number, move_to_division: 'paving' },
      `move ${po.po_number} from turf to paving`);
    ok('(control) Turf L2 + Purchasing L3: the card moving a Turf order to Paving is made', p.card && p.card.kind === 'po.move', p.error);
    await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify({ purchase_orders: 'level3' }), IDS['z30.j.t2p3m']]);
    const c = p.card ? await confirm('z30.j.t2p3m', p.card) : null;
    ok('  confirmed after its Turf role was taken away: refused (403), the card says central purchasing does not move Turf orders to Paving',
      c && c.statusCode === 403 && c.body.card && c.body.card.status === 'refused'
        && String(c.body.card.result && c.body.card.result.message || c.body.error || '').includes(B2_CARD_REASON(BY['z30.buy3'], 'turf', 'paving')),
      c && [c.statusCode, c.body && c.body.card && c.body.card.status, c.body && (c.body.error || (c.body.card && c.body.card.result && c.body.card.result.message))]);
    ok('  and the order is still on the Turf list with its cost row, not on Paving\'s', await stored('turf', po.id) && !(await stored('paving', po.id)) && (await rowsLeft(rowIds)) === rowIds.length);
  }
  {
    // The handler's own answer to a Mathis call (req.mathis set in-process):
    // the 403, never the old page's "moved" answer — whatever policy said.
    const { po, rowIds } = await seedWithRow('turf');
    const r = await page('POST', `/api/purchase-orders?division=paving&from=turf`, { purchaseOrder: movedCopy(po), editedFields: MOVE_FIELDS }, 'z30.j.p3b3', {});
    ok('a move to Paving confirmed from a card (req.mathis) by Paving L3 + Purchasing L3: the handler refuses it too (403, with the reason)',
      r.statusCode === 403 && r.body && r.body.detail === B2_REASON('turf', 'paving') && r.body.moveRefused && r.body.moveRefused.to === 'paving'
        && await stored('turf', po.id) && (await rowsLeft(rowIds)) === rowIds.length, [r.statusCode, r.body]);
  }

  section('J6. Undo: a move has none, and the card says who may move the order out of where it lands');
  {
    const g = await seed(GENERAL);
    const p = await propose('z30.buy3', 'propose_purchase_order_change', { division: GENERAL, po: g.po_number, move_to_division: 'turf' },
      `move ${g.po_number} from general to turf`);
    const c = p.card ? await confirm('z30.buy3', p.card) : null;
    ok('(control) Purchasing L3: a card moving a General order into Turf is made and lands', p.card && c && c.statusCode === 200 && await stored('turf', g.id), p.error || (c && c.body));
    const undo = c && c.body.card && c.body.card.result && c.body.card.result.undo;
    // It may not move the order out of Turf at all now (nor delete it), so
    // the card says that, not only that General is closed to it.
    ok('  the card says, before the confirm, that there is no Undo and moving it out of Turf Management takes level 3 or admin in Turf Management',
      p.card && (p.card.notes || []).includes(NO_UNDO_OUT('turf')) && !(p.card.notes || []).includes(NO_UNDO_PLAIN) && !(p.card.notes || []).includes(NO_UNDO_BACK('turf')), p.card && p.card.notes);
    ok('  its done result offers no Undo, in the same words', undo && undo.offered === false && undo.note === NO_UNDO_OUT('turf'), undo);
    const u = p.card ? await act({ op: 'undo', id: p.card.id, thread: p.thread }, 'z30.buy3') : null;
    ok('(control)   an Undo asked anyway is refused (409), nothing moved', u && u.statusCode === 409 && await stored('turf', g.id) && !(await stored(GENERAL, g.id)), u && [u.statusCode, u.body && u.body.error]);
    ok('  and in the same words', u && u.body && u.body.error === NO_UNDO_OUT('turf'), u && u.body && u.body.error);
    const now = (await list('turf')).find(o => o.id === g.id);
    const on = await propose('z30.buy3', 'propose_purchase_order_change', { division: 'turf', po: now.po_number, move_to_division: 'paving' },
      `move ${now.po_number} from turf to paving`);
    ok('  moving it on to Paving is a new move of a Turf order: refused for central purchasing, nothing proposed, still in Turf',
      !on.card && typeof on.error === 'string' && on.error.includes(B2_CARD_REASON(BY['z30.buy3'], 'turf', 'paving')) && await stored('turf', g.id), on.card ? on.card.kind : on.error);
  }
  {
    // Turf L2 + Purchasing L3 moves a Turf order (its own level) into Quarry,
    // which it reaches only through Purchasing: it cannot move it back.
    const { po } = await seedWithRow('turf');
    const p = await propose('z30.t2p3', 'propose_purchase_order_change', { division: 'turf', po: po.po_number, move_to_division: 'quarry' },
      `move ${po.po_number} from turf to quarry`);
    const c = p.card ? await confirm('z30.t2p3', p.card) : null;
    ok('(control) Turf L2 + Purchasing L3: a card moving a Turf order into Quarry is made and lands', p.card && c && c.statusCode === 200 && await stored('quarry', po.id), p.error || (c && c.body));
    const undo = c && c.body.card && c.body.card.result && c.body.card.result.undo;
    const u = p.card ? await act({ op: 'undo', id: p.card.id, thread: p.thread }, 'z30.t2p3') : null;
    ok('  its card, its done result and an Undo asked anyway (409) say there is no Undo and moving it out of Quarry takes level 3 or admin in Quarry',
      p.card && (p.card.notes || []).includes(NO_UNDO_OUT('quarry')) && undo && undo.offered === false && undo.note === NO_UNDO_OUT('quarry')
        && u && u.statusCode === 409 && u.body && u.body.error === NO_UNDO_OUT('quarry'), { notes: p.card && p.card.notes, undo, u: u && [u.statusCode, u.body && u.body.error] });
    const now = (await list('quarry')).find(o => o.id === po.id);
    const back = await propose('z30.t2p3', 'propose_purchase_order_change', { division: 'quarry', po: now.po_number, move_to_division: 'turf' },
      `move ${now.po_number} from quarry to turf`);
    ok('  and moving it back to Turf is a new move of a Quarry order: refused, nothing proposed, still in Quarry',
      !back.card && typeof back.error === 'string' && back.error.includes(B2_CARD_REASON(BY['z30.t2p3'], 'quarry', 'turf')) && await stored('quarry', po.id), back.card ? back.card.kind : back.error);
  }
  {
    // B1's note stays for a login that may move it on, but not back to General.
    const g = await seed(GENERAL);
    const p = await propose('z30.t2p3', 'propose_purchase_order_change', { division: GENERAL, po: g.po_number, move_to_division: 'turf' },
      `move ${g.po_number} from general to turf`);
    const c = p.card ? await confirm('z30.t2p3', p.card) : null;
    const undo = c && c.body.card && c.body.card.result && c.body.card.result.undo;
    ok('(control) Turf L2 + Purchasing L3: a General order moved into Turf — its card and done result say moving it back to General takes level 3 or admin in Turf Management',
      p.card && (p.card.notes || []).includes(NO_UNDO_BACK('turf')) && c && c.statusCode === 200 && undo && undo.note === NO_UNDO_BACK('turf') && await stored('turf', g.id),
      { error: p.error, notes: p.card && p.card.notes, undo });
  }
  {
    // A login that may move it back keeps the plain note.
    const { po } = await seedWithRow('paving');
    const p = await propose('z30.coTP', 'propose_purchase_order_change', { division: 'paving', po: po.po_number, move_to_division: 'turf' },
      `move ${po.po_number} from paving to turf`);
    const c = p.card ? await confirm('z30.coTP', p.card) : null;
    const undo = c && c.body.card && c.body.card.result && c.body.card.result.undo;
    ok('(control) company admin with Turf and Paving admin: a Paving order moved into Turf keeps "Moving it back is a new move"',
      p.card && (p.card.notes || []).includes(NO_UNDO_PLAIN) && c && c.statusCode === 200 && undo && undo.note === NO_UNDO_PLAIN, { error: p.error, notes: p.card && p.card.notes, undo });
  }

  section('J7. Other ways a division\'s order might leave for another division — each takes nothing from it');
  {
    // a) Paving's whole-list save naming a Turf order's id (with its delivery
    //    and cost-row link), by Paving L3 + Purchasing L3: not stored in
    //    Paving (it lives in Turf); a Paving delete then finds nothing.
    const { po, rowIds } = await seedWithRow('turf');
    const g = await page('GET', '/api/purchase-orders?division=paving', null, 'z30.j.p3b3');
    const sent = (g.body.purchaseOrders || []).concat([movedCopy(po, po.po_number)]);
    const put = await page('PUT', '/api/purchase-orders?division=paving', { purchaseOrders: sent, editedFields: {}, editedLineFields: {},
      deletedLineIds: {}, deletedOrderIds: [], baseUpdatedAt: g.body.updatedAt }, 'z30.j.p3b3');
    const del = await page('DELETE', `/api/purchase-orders?division=paving&id=${encodeURIComponent(po.id)}`, null, 'z30.j.p3b3');
    ok('(control) Paving L3 + Purchasing L3: Paving\'s whole-list save naming a Turf order\'s id does not put it on Paving; a Paving delete then takes nothing; Turf keeps it with its cost row',
      del.statusCode === 200 && del.body.found === false && await stored('turf', po.id) && !(await stored('paving', po.id))
        && (await rowsLeft(rowIds)) === rowIds.length, { put: [put.statusCode, put.body && put.body.error], del: [del.statusCode, del.body], rows: await rowsLeft(rowIds) });
  }
  {
    // b) A POST into Paving with no `from`, naming a Turf order's id.
    const { po, rowIds } = await seedWithRow('turf');
    const r = await page('POST', '/api/purchase-orders?division=paving', { purchaseOrder: movedCopy(po, po.po_number), editedFields: MOVE_FIELDS }, 'z30.j.p3b3');
    ok('(control) Paving L3 + Purchasing L3: a save into Paving with no `from`, naming a Turf order\'s id, is answered "moved" to Turf; nothing written on Paving; Turf keeps the order and its cost row',
      r.statusCode === 200 && r.body.moved === true && r.body.division === 'turf' && !(await stored('paving', po.id)) && await stored('turf', po.id)
        && (await rowsLeft(rowIds)) === rowIds.length, r.body);
  }
  {
    // c) A move into Paving naming a list the login holds itself (Kiewit,
    //    level 3) as the one it leaves, for an order that lives in Turf.
    await addLogin('z30.j.k3v3b3', { kiewit: 'level3', paving: 'level3', purchase_orders: 'level3' }, 'level3');
    const { po, rowIds } = await seedWithRow('turf');
    const r = await moveTo('kiewit', 'paving', po, 'z30.j.k3v3b3', true);
    ok('(control) a move into Paving saying it leaves Kiewit (Kiewit L3 + Paving L3 + Purchasing L3), of an order that lives in Turf: not stored in Paving; Turf keeps it and its cost row',
      !(await stored('paving', po.id)) && await stored('turf', po.id) && (await rowsLeft(rowIds)) === rowIds.length,
      [r.statusCode, r.body && (r.body.moved ? 'moved ' + r.body.division : r.body.error)]);
  }

  section('J8. The page and the server agree on who may move an order out of each list');
  {
    const vm = require('vm');
    const fsx = require('fs');
    const { requireFn } = require('./lib/fn-source');
    const src = fsx.readFileSync(path.join(ROOT, 'purchase-orders.html'), 'utf8');
    const caps = (user, d) => {
      const ctx = { fctUser: user, GENERAL, DIVISION: GENERAL, PO_SOURCE: SOURCES };
      vm.createContext(ctx);
      vm.runInContext(requireFn(src, '_levelIn', 'purchase-orders.html') + '\n' + requireFn(src, 'capsFor', 'purchase-orders.html')
        + '\nthis.__out = capsFor(' + JSON.stringify(d) + ');', ctx);
      return ctx.__out;
    };
    let bad = 0;
    const seen = [];
    for (const L of ALL_L) {
      const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[L.u] } }, fakeRes());
      for (const d of DIVS) {
        const want = ownUp(L, d);
        const sv = auth.poCapabilities(payload, d).canMoveOut;
        const pg = caps(payload, d).canMoveOut;
        if (sv !== want || pg !== want) { bad++; seen.push(`${L.u} on ${d}: want ${want}, server ${sv}, page ${pg}`); }
      }
    }
    ok(`moving an order out of a list: the server (canMoveOut) and the page (capsFor) both follow the login's own role there at level 2 and up, for all ${ALL_L.length * DIVS.length} login/list pairs`,
      bad === 0, seen.slice(0, 8).join('; '));
  }
}

// ── F. The job pages' delete (whole-list PUT): already the division's own level ─
async function jobPagePuts() {
  section('F. The job pages\' ✕ (the whole-list save) and the General list\'s, unchanged');
  async function putDeleting(division, as) {
    const keep = await seed(division);
    const gone = await seed(division);
    const g = await page('GET', `/api/purchase-orders?division=${division}`, null, 'z30.plat');
    const sent = (g.body.purchaseOrders || []).filter(o => o.id !== gone.id).map(o => { const c = Object.assign({}, o); delete c._division; return c; });
    const r = await page('PUT', `/api/purchase-orders?division=${division}`, { purchaseOrders: sent, editedFields: {}, editedLineFields: {},
      deletedLineIds: {}, deletedOrderIds: [gone.id], baseUpdatedAt: g.body.updatedAt }, as);
    return { r, keep, gone, still: await stored(division, gone.id), kept: await stored(division, keep.id) };
  }
  {
    const x = await putDeleting('turf', 'z30.t3p1');
    ok('(control) Turf L3 + Purchasing L1: the Turf tab\'s save takes the order off', x.r.statusCode === 200 && !x.still && x.kept, [x.r.statusCode, x.r.body && x.r.body.error]);
  }
  {
    const x = await putDeleting('turf', 'z30.t2p3');
    ok('(control) Turf L2 + Purchasing L3: the Turf tab\'s save keeps the order it named as deleted', x.r.statusCode === 200 && x.still
      && Array.isArray(x.r.body.keptOrders) && x.r.body.keptOrders.some(k => (k && (k.id || k)) === x.gone.id || JSON.stringify(k).includes(x.gone.id)), x.r.body);
  }
  {
    const x = await putDeleting('paving', 'z30.buy3');
    ok('(control) Purchasing L3: no whole-list save of Paving at all (403)', x.r.statusCode === 403 && x.still, [x.r.statusCode, x.r.body]);
  }
  {
    const x = await putDeleting(GENERAL, 'z30.buy3');
    ok('(control) Purchasing L3: the General list\'s save takes a General order off', x.r.statusCode === 200 && !x.still && x.kept, [x.r.statusCode, x.r.body && x.r.body.error]);
  }
  {
    const x = await putDeleting(GENERAL, 'z30.buy2');
    ok('(control) Purchasing L2: the General list\'s save keeps it', x.r.statusCode === 200 && x.still, [x.r.statusCode, x.r.body && x.r.body.error]);
  }
}

// ── G. Approving and editing are untouched ──────────────────────────────────
async function editsUntouched() {
  section('G. Central purchasing still approves and edits division orders (unchanged)');
  for (const d of ['turf', 'paving', 'quarry']) {
    const po = await seed(d);
    const r = await page('POST', `/api/purchase-orders?division=${d}`, { purchaseOrder: Object.assign({}, po, { status: 'approved', title: 'Approved by purchasing' }),
      editedFields: ['status', 'title'] }, 'z30.buy3');
    const now = (await list(d)).find(o => o.id === po.id);
    ok(`(control) Purchasing L3 approves and retitles a ${LABEL[d]} order`, r.statusCode === 200 && now && now.status === 'approved' && now.title === 'Approved by purchasing',
      [r.statusCode, r.body && r.body.error, now && now.status]);
  }
  const a = await authzOf('z30.buy3');
  ok('(control) its card tier on a Turf order is still level 3 (approving, editing)', require(path.join(ROOT, 'api/lib/mathis-actions/policy.js')).tierFor(a, 'turf') === 'level3');
}

// ── H. Mathis's help ────────────────────────────────────────────────────────
async function helpText() {
  section('H. Mathis help on the job page\'s Purchase Orders tab');
  for (const [u, d] of [['z30.t2p3', 'turf']]) {
    const a = await authzOf(u);
    const t = (help.helpFor(a, d, 'purchase_orders') || { text: '' }).text;
    ok(`${BY[u].label}: told deleting an order takes level 3 or admin in ${LABEL[d]}, and nothing about deleting on the Purchase Orders page`,
      /Deleting an order takes level 3 or admin in Turf Management\./.test(t) && !/Purchasing level deletes/.test(t) && !/✕/.test(t), t);
  }
  {
    const a = await authzOf('z30.t3p1');
    const t = (help.helpFor(a, 'turf', 'purchase_orders') || { text: '' }).text;
    ok('(control) Turf L3 + Purchasing L1: told to delete with "✕"', /To delete an order, use "✕" at the right end of its row/.test(t), t);
  }
}

(async () => {
  let crashed = null;
  try {
    await setUp();
    await deletes();
    await serverRestores();
    await deleteCards();
    await restoreCards();
    await undos();
    await undoNotes();
    await companyAdminGrant();
    await jobPagePuts();
    await editsUntouched();
    await helpText();
    await moveToGeneral();
    await movesOut();
  } catch (e) {
    crashed = e;
    failed++;
    console.log('  ✗ crashed: ' + (e && e.stack || e));
  } finally {
    await cleanUp().catch(() => {});
    await pool.end().catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed || crashed ? 1 : 0);
})();
