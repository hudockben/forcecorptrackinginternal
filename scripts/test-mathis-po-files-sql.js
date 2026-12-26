#!/usr/bin/env node
'use strict';
/**
 * Lane G: one Confirm makes a purchase order (or a delivery on a named order)
 * and attaches the PDF or picture it was read from, against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-po-files-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis-actions.js,
 * api/purchase-orders.js, api/documents.js and api/document-upload-url.js
 * (signed in as the user), the sweep, and the change layer's propose() as the
 * chat turn calls it. The neon driver is swapped for this pool; object
 * storage is an in-memory S3 behind global.fetch. No model is called.
 *
 * Invented data only: company POFILETEST, jobs "Job 1001 Maple Park Fields"
 * and "Job 3003 Birch Yard", suppliers "Acme Stone Co." and "Sample
 * Aggregates", files invoice-4471.pdf, receipt.jpg, quote-0001.pdf and
 * private-memo-7.pdf, each printing 12 tons at $40.00, total $480.00.
 *
 * The later sections each run on their own (one that throws is one failure,
 * and the rest still run): the file budget, a plain order card and one with
 * its file replacing each other, an invoice booked while a card waited or at
 * the same moment, the level and the library file checked again at Confirm,
 * the order's Undo window and its routing, stored copies dropped, a file's
 * name masked in the change log, and an older tab's Cancel. ONLY=<names>
 * runs those of them alone (LATER's keys; 'main' for the first part).
 * docs9: "Attach the file again" quotes each name (F3), and is not offered
 * when the file was moved to the trash after the order was saved (TF-1).
 * T(A)-4 as the owner set it (26 December): "make a PO for it" with two
 * invoices sent earlier asks which, a button each, and the button's answer
 * makes the card with that invoice (earlierWhich).
 */

const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-po-files-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
process.env.CRON_SECRET = 'sweep-secret';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';
delete process.env.S3_MAX_UPLOAD_BYTES;
delete process.env.ANTHROPIC_API_KEY;

const pool = new Pool({ connectionString: URL_, max: 10 });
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

// ── The in-memory object store ──────────────────────────────────────────────
const S3 = new Map();
function s3Res(status, headers, body) {
  const h = Object.assign({}, headers || {});
  return { ok: status >= 200 && status < 300, status,
    headers: { get: k => (h[String(k).toLowerCase()] == null ? null : String(h[String(k).toLowerCase()])) },
    text: async () => (body == null ? '' : String(body)),
    arrayBuffer: async () => (Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''))) };
}
global.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = String(init.method || 'GET').toUpperCase();
  const key = u.pathname.split('/').slice(2).map(s => decodeURIComponent(s)).join('/');
  if (method === 'PUT') {
    S3.set(key, { body: Buffer.isBuffer(init.body) ? Buffer.from(init.body) : Buffer.from(init.body || ''), type: (init.headers || {})['Content-Type'] || null });
    return s3Res(200);
  }
  if (method === 'HEAD') { const o = S3.get(key); return o ? s3Res(200, { 'content-length': o.body.length, 'content-type': o.type }) : s3Res(404); }
  if (method === 'GET') { const o = S3.get(key); return o ? s3Res(200, { 'content-length': o.body.length }, o.body) : s3Res(404, {}, 'NoSuchKey'); }
  if (method === 'DELETE') { S3.delete(key); return s3Res(204); }
  return s3Res(400);
};

// ── Spies on the handlers invoke() runs ─────────────────────────────────────
const calls = [];
let handlerHook = null;
function spy(rel) {
  const p = path.join(ROOT, rel);
  const real = require(p);
  const name = path.basename(rel, '.js');
  const wrapped = async (req, res) => {
    calls.push({ name, method: req.method, query: Object.assign({}, req.query), mathis: req.mathis || null });
    if (handlerHook) {
      const r = await handlerHook(name, req);
      // thenFail: the handler does its work, and the answer is lost.
      if (r && r.thenFail) { await real(req, fakeRes()); return res.status(r.status).json(r.body); }
      if (r) return res.status(r.status).json(r.body);
    }
    return real(req, res);
  };
  Object.assign(wrapped, real);
  require.cache[p].exports = wrapped;
  return wrapped;
}
spy('api/documents.js');
spy('api/document-upload-url.js');
spy('api/purchase-orders.js');

const jwt = require('jsonwebtoken');
const auth = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const tools_ = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const actions = require(path.join(ROOT, 'api/lib/mathis-actions'));
const poHandler = require(path.join(ROOT, 'api/purchase-orders.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const sweepHandler = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));
const library = require(path.join(ROOT, 'api/lib/mathis-library.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const sqlP = makeSql(pool);

const CO = 'POFILETEST';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-20';
const NEW = ['files', 'multi', 'po-file'];
const OLD = ['files', 'multi'];

const PEOPLE = {
  'demo.admin': { roles: { turf: 'admin', quarry: 'admin', purchase_orders: 'admin' } },
  'demo.l3': { roles: { turf: 'level3' } },
  'demo.l2': { roles: { turf: 'level2', quarry: 'level2' } },
  'demo.l1': { roles: { turf: 'level1' } },
  'demo.sales': { roles: { turf: 'sales' } },
  'demo.buyer': { roles: { purchase_orders: 'level2' } },
  'demo.both': { roles: { turf: 'level2', purchase_orders: 'level2' } },
};

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM document_links WHERE document_id IN (SELECT id FROM project_documents WHERE company_code = $1)', [CO]);
  await q('DELETE FROM document_audit_log WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_documents WHERE company_code = $1', [CO]);
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

function token(username, roles) {
  return jwt.sign({ userId: IDS[username], username, name: username, companyCode: CO, role: 'level1', divisionRoles: roles }, process.env.JWT_SECRET);
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Turf Co.', '{turf,quarry,purchase_orders}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3) RETURNING id`,
      [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = token(username, p.roles);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['j1001', 'j3003']);
  await blob('fct_project_j1001', { id: 'j1001', 'project-name': 'Maple Park Fields', 'job-number': '1001',
    bidItems: [{ cost_code: '200', sub_code: '', description: 'Stone Base' }] });
  await blob('fct_project_j3003', { id: 'j3003', 'project-name': 'Birch Yard', 'job-number': '3003',
    bidItems: [{ cost_code: '300', sub_code: '', description: 'Topsoil' }] });
  await blob('fct_lists', { suppliers: [{ name: 'Acme Stone Co.' }, { name: 'Sample Aggregates' }], employees: [] });
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, write() { return true; } };
}
async function call(h, method, url, body, as, extra) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: Object.assign({ authorization: 'Bearer ' + TOKENS[as || 'demo.admin'], 'x-fct-page-rev': '99' }, extra || {}) };
  await h(req, res);
  return res;
}
const act = (body, as) => call(actHandler, 'POST', '/api/ai/mathis-actions', body, as);
async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `turn-g-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = await actions.store.openNeeds(sqlP, { companyCode: CO, userId: IDS[user], threadId: thread });
  const out = await actions.propose({
    sql: sqlP, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: o.attachments || [], openNeeds, seenLibraryIds: o.seen || [],
    multi: true, caps: o.caps === undefined ? NEW : o.caps,
  }, tool, input);
  return Object.assign(out, { thread });
}
const confirm = (user, card, extra) => act(Object.assign({ op: 'confirm', id: card.id, thread: card.thread, caps: NEW }, extra || {}), user);
const cancel = (user, card, extra) => act(Object.assign({ op: 'cancel', id: card.id, thread: card.thread, caps: NEW }, extra || {}), user);
const undo = (user, card, extra) => act(Object.assign({ op: 'undo', id: card.id, thread: card.thread, caps: NEW, today: TODAY }, extra || {}), user);
async function actionRow(id) { return (await q('SELECT * FROM mathis_actions WHERE id = $1', [id]))[0]; }
async function itemRows(id) { return q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [id]); }
async function docsOf(division) {
  return q(`SELECT d.*, COALESCE((SELECT json_agg(json_build_object('t', l.link_type, 'id', l.target_id) ORDER BY l.link_type, l.target_id)
              FROM document_links l WHERE l.document_id = d.id), '[]') AS links
            FROM project_documents d WHERE d.company_code = $1 AND d.division = $2 AND d.deleted_at IS NULL ORDER BY d.uploaded_at, d.id`, [CO, division]);
}
async function listOf(division) {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:${division}`]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
async function quietHour() { await q("UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 days' WHERE company_code = $1", [CO]); }
const own = (p) => Object.assign({}, p.card, { thread: p.thread });

// ── Files in the library (generated here: invented, round figures) ─────────
const PDF = text => Buffer.from(`%PDF-1.4\n% ${text.replace(/\n/g, ' ')}\n${'0'.repeat(300)}\n%%EOF\n`);
const JPG = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), crypto.randomBytes(400), Buffer.from([0xff, 0xd9])]);
async function libDoc(owner, o) {
  const bytes = o.bytes;
  const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
                       content_type, kind, size_bytes, sha256, part_count, status, text_chars)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, 'ready', $13) RETURNING id`,
  [CO, IDS[owner], owner, o.visibility || 'private', o.division || null, o.minLevel || 'basic', o.filename, o.filename,
    o.contentType, o.kind, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), o.text ? o.text.length : 0]);
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, bytes]);
  if (o.text) await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, CO, o.text]);
  return { id, bytes, text: o.text, filename: o.filename };
}
// Each order's invoice its own number (4471 first): one invoice booked twice
// is the already-booked check's to catch (T(G)-11), not every section's.
let invSeq = 4470;
const invoiceText = n => `ACME STONE CO.\nInvoice ${n}\nDate 12/01/2026\nCrushed stone 12 tons @ 40.00 = 480.00\nTotal $480.00`;
const pdfDoc = async (owner, extra) => {
  const inv = String((extra && extra.inv) || ++invSeq);
  const text = (extra && extra.text) || invoiceText(inv);
  const d = await libDoc(owner, Object.assign({ filename: 'invoice-4471.pdf', contentType: 'application/pdf', kind: 'pdf', bytes: PDF(`${text} ${crypto.randomBytes(6).toString('hex')}`), text }, extra || {}));
  return Object.assign(d, { inv });
};
const att = (d, text) => ({ id: d.id, title: d.filename, text: text === undefined ? (d.text || '') : text });

const ASK = 'make a PO for this on Turf Job 1001, code 200';
function createInput(doc, extra) {
  const s = String(doc.id);
  return Object.assign({
    division: 'turf', job: '1001', cost_code: '200', supplier: 'Acme Stone Co.',
    deliveries: [{ date: '12/01/2026', qty: 12, unit_cost: 40, invoice_num: doc.inv || '4471' }],
    sources: { supplier: s, 'deliveries.0.date': s, 'deliveries.0.qty': s, 'deliveries.0.unit_cost': s, 'deliveries.0.invoice_num': s, invoice_total: s },
    invoice_total: 480,
    document: { attached: 1 },
  }, extra || {});
}

async function suite() {
  section('T(G)-1: one card, one Confirm: the order, its delivery and the file, linked po and po_line');
  await quietHour();
  const d1 = await pdfDoc('demo.l2');
  const p1 = await propose('demo.l2', 'propose_purchase_order', createInput(d1), { message: ASK, attachments: [att(d1)] });
  ok('the PO tool takes `document` from a \'po-file\' console (at the base its strict schema refused it: two cards)', Boolean(p1.card) && !p1.error, p1.error);
  if (!p1.card) return;
  const c1 = own(p1);
  ok('one card, of kind po.create.files', c1.kind === 'po.create.files', c1.kind);
  const items1 = await itemRows(c1.id);
  ok('its first item is the order (seq 1, po.create) with no request.attach', items1[0] && Number(items1[0].seq) === 1 && items1[0].kind === 'po.create'
    && !items1[0].request.attach, items1.map(i => [i.seq, i.kind]));
  ok('  then the file (seq 2), on the order and its delivery', items1[1] && Number(items1[1].seq) === 2 && items1[1].kind === 'po.delivery.attach'
    && items1[1].request.target.type === 'po_line', items1[1] && items1[1].request.target);
  const rowsOf = c => (c.blocks || []).flatMap(b => b.rows || []);
  ok('the delivery reads "read from invoice-4471.pdf"', rowsOf(c1).some(r => r.key === 'delivery' && /read from invoice-4471\.pdf/.test(r.source || '')), rowsOf(c1));
  ok('the file row, and "Invoice total read: $480.00 \u00b7 this card: $480.00"', rowsOf(c1).some(r => r.key === 'file' && r.after === 'invoice-4471.pdf')
    && rowsOf(c1).some(r => r.key === 'invoice_total' && r.after === 'Invoice total read: $480.00 \u00b7 this card: $480.00'), rowsOf(c1));
  ok('where it goes, in Turf\'s words', (c1.sections || []).some(s => s.key === 'where' && s.items.some(i =>
    i === 'invoice-4471.pdf: on the order\'s paperclip, on this delivery, and in the order\'s folder in Turf Management Documents.')), c1.sections);
  ok('PO line unit costs show at level 2', JSON.stringify(rowsOf(c1)).includes('$40.00'));
  const before = (await listOf('turf')).length;
  const r1 = await confirm('demo.l2', c1);
  ok('one Confirm: done', r1.statusCode === 200 && r1.body.card && r1.body.card.status === 'done', [r1.statusCode, r1.body]);
  const po1 = (await listOf('turf')).find(o => o.id === items1[0].record_id);
  ok('the order is on the list with its delivery', Boolean(po1) && (await listOf('turf')).length === before + 1 && (po1.lines || []).length === 1);
  const doc1 = (await docsOf('turf')).find(d => d.filename === 'invoice-4471.pdf' && (d.links || []).some(l => l.t === 'po' && l.id === String(po1 && po1.id)));
  ok('the file is linked po and po_line', Boolean(doc1) && doc1.links.some(l => l.t === 'po_line'), doc1 && doc1.links);
  ok('  with bytes equal to the library\'s', Boolean(doc1) && S3.has(doc1.storage_key) && S3.get(doc1.storage_key).body.equals(d1.bytes));
  ok('the done card says both', /^Created PO-\d{4} in Turf Management\. invoice-4471\.pdf is on it\.$/.test(r1.body.card.result.message), r1.body.card.result.message);
  ok('  and announces the file and the order', r1.body.card.result.touched && r1.body.card.result.touched.kind === 'doc'
    && (r1.body.card.result.touched.also || []).some(a => a.kind === 'po'), r1.body.card.result.touched);
  const done1 = r1.body.card;

  section('T(G)-6: Undo of a done card');
  const u2 = await undo('demo.l2', done1, { mode: 'order' });
  ok('"Undo order" at level 2: the level 2 sentence', u2.statusCode === 403 && /^Undo is not available at your level\. Ask a level 3 user to delete PO-\d{4}\.$/.test(u2.body.error), [u2.statusCode, u2.body.error]);
  const u0 = await undo('demo.l2', done1, {});
  ok('an undo with no seq is the order\'s, never "Say which file to take back."', u0.body.error !== 'Say which file to take back.' && /level 3/.test(u0.body.error || ''), u0.body.error);
  const uf = await undo('demo.l2', done1, { seq: 2, mode: 'trash' });
  ok('the file\'s take-back by its seq opens a docs.trash card', uf.statusCode === 200 && uf.body.card && uf.body.card.kind === 'docs.trash', [uf.statusCode, uf.body.error]);
  ok('the old console\'s Undo is refused with the out-of-date sentence', (await undo('demo.l2', done1, { caps: OLD, mode: 'order' })).body.error
    === 'This card makes the order and attaches its file. This Mathis tab is out of date: reload the page, then confirm it again.');
  // A non-asker's copy: the file part redacted, the order's line kept.
  const row1 = await actionRow(c1.id);
  const other = actions.execute.clientCard(row1, await authzOf('demo.l3'));
  ok('another reader sees the file masked', (other.files || []).every(f => !f.libraryId && !f.sourceLine));

  section('The level 3 order Undo opens a po.delete card');
  await quietHour();
  const d3 = await pdfDoc('demo.l3');
  const p3 = await propose('demo.l3', 'propose_purchase_order', createInput(d3), { message: ASK, attachments: [att(d3)] });
  const r3 = p3.card ? await confirm('demo.l3', own(p3)) : { body: {} };
  ok('a level 3 makes one too', r3.statusCode === 200, [r3.statusCode, r3.body.error, p3.error]);
  if (r3.statusCode === 200) {
    ok('  its card offers "Undo order"', r3.body.card.result.undo && r3.body.card.result.undo.offered === true, r3.body.card.result.undo);
    const u3 = await undo('demo.l3', r3.body.card, { mode: 'order' });
    ok('  which opens po.delete', u3.statusCode === 200 && u3.body.card && u3.body.card.kind === 'po.delete', [u3.statusCode, u3.body.error]);
  }

  section('T(G)-2: a picture whose stored read holds the figures');
  await quietHour();
  const RECEIPT = 'Acme Stone Co. receipt Invoice 4600 Date 12/01/2026 Qty 12 tons Unit 40.00 Amount 480.00';
  const pic = Object.assign(await libDoc('demo.l2', { filename: 'receipt.jpg', contentType: 'image/jpeg', kind: 'image', bytes: JPG(), text: RECEIPT }), { inv: '4600' });
  const a2 = await authzOf('demo.l2');
  const loaded = await tools_.loadAttachments({ sql: sqlP, companyCode: CO, authz: a2 }, a2, [pic.id], { files: true, poFile: true });
  ok('loadAttachments keeps the stored read as server-only anchorText for a \'po-file\' console', loaded[0] && loaded[0].image && /Unit 40\.00/.test(loaded[0].anchorText || ''), loaded[0] && Object.keys(loaded[0]));
  const loadedOld = await tools_.loadAttachments({ sql: sqlP, companyCode: CO, authz: a2 }, a2, [pic.id], { files: true });
  ok('  and not for any other', loadedOld[0] && !('anchorText' in loadedOld[0]));
  const p2 = await propose('demo.l2', 'propose_purchase_order', createInput(pic, { invoice_total: undefined, sources: Object.fromEntries(
    ['supplier', 'deliveries.0.date', 'deliveries.0.qty', 'deliveries.0.unit_cost', 'deliveries.0.invoice_num'].map(k => [k, String(pic.id)])) }),
  { message: ASK, attachments: loaded });
  ok('each field is "read from receipt.jpg"', p2.card && rowsOf(own(p2)).some(r => r.key === 'delivery' && /read from receipt\.jpg/.test(r.source || '')), p2.error || (p2.card && rowsOf(own(p2))));

  section('T(G)-3: the PDF on message 1, the words on message 2');
  await quietHour();
  const d4 = await pdfDoc('demo.l2');
  const th = await newThread('demo.l2');
  await q("INSERT INTO mathis_messages (thread_id, role, content, attachment_ids) VALUES ($1, 'user', 'here is the invoice', $2::jsonb)", [th, JSON.stringify([d4.id])]);
  const msg4 = `make a PO for invoice 4471 I sent on Turf Job 1001, code 200`;
  const p4 = await propose('demo.l2', 'propose_purchase_order', createInput(d4, { document: { earlier: 'invoice 4471' } }), { message: msg4, thread: th });
  ok('fields read "(earlier message)" and the card attaches it', p4.card && p4.card.kind === 'po.create.files'
    && rowsOf(own(p4)).some(r => /read from invoice-4471\.pdf \(earlier message\)/.test(r.source || '')), p4.error || (p4.card && rowsOf(own(p4))));

  section('T(G)-4: the register fails: the order stands, partial, "Attach the file again"');
  await quietHour();
  const d5 = await pdfDoc('demo.l2');
  const p5 = await propose('demo.l2', 'propose_purchase_order', createInput(d5), { message: ASK, attachments: [att(d5)] });
  handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' ? { status: 400, body: { error: 'That folder was removed.' } } : undefined);
  const r5 = p5.card ? await confirm('demo.l2', own(p5)) : { body: {} };
  handlerHook = null;
  const items5 = p5.card ? await itemRows(p5.card.id) : [];
  ok('the order stands', items5[0] && (await listOf('turf')).some(o => o.id === items5[0].record_id));
  ok('the card is partial, naming it', r5.body.card && r5.body.card.status === 'partial'
    && /^PO-\d{4} was saved; invoice-4471\.pdf could not be attached\./.test(r5.body.card.result.message), r5.body.card && r5.body.card.result);
  ok('  with "Attach the file again" words, the name quoted', r5.body.card && r5.body.card.result.again && /^Attach the file "invoice-4471\.pdf" to PO-\d{4} again$/.test(r5.body.card.result.again.message),
    r5.body.card && r5.body.card.result.again);
  ok('  and no stored copy left over', items5[1] && (!items5[1].result.file.ticket || !S3.has(items5[1].result.file.ticket.storageKey)));
  const otherView = actions.execute.clientCard(await actionRow(p5.card.id), await authzOf('demo.l3'));
  ok('another reader\'s copy still says the order was saved', /^PO-\d{4} was saved\./.test(otherView.result.message) && !otherView.result.again, otherView.result);
  const again = await propose('demo.l2', 'propose_attach_to_purchase_order', { po: items5[0].request.call.body.purchaseOrder.po_number, files: [{ library_id: d5.id }] },
    { message: r5.body.card.result.again.message, seen: [d5.id], caps: NEW });
  ok('"Attach the file again" makes a po.attach card for the same file', again.card && again.card.kind === 'po.attach', again.error);
  const gate = actions.intent.gate({ message: r5.body.card.result.again.message, renders: ['action', 'files', 'multi', 'po-file'], threadOwned: true,
    shared: false, needs: null, fileCount: 0, records: null });
  ok('  its words, sent with no file on them, are offered the filing tools', gate.files === true, gate);
  // docs9 F3: a library title with make words in it ("Export to Excel.pdf")
  // is a name in the words the button sends, never a file asked to be made.
  const madeName = r5.body.card.result.again.message.replace('invoice-4471.pdf', 'Export to Excel.pdf');
  const gate2 = actions.intent.gate({ message: madeName, renders: ['action', 'files', 'multi', 'po-file'], threadOwned: true,
    shared: false, needs: null, fileCount: 0, records: null });
  ok('  a name with make words in it ("Export to Excel.pdf"): still the filing tools, and no make line', gate2.files === true && gate2.makeHelp === false,
    [madeName, gate2.files, gate2.makeHelp]);

  section('T(G)-6: Phase A fails: nothing written, no number used');
  await quietHour();
  const d6 = await pdfDoc('demo.l2');
  const p6 = await propose('demo.l2', 'propose_purchase_order', createInput(d6), { message: ASK, attachments: [att(d6)] });
  const n6 = (await listOf('turf')).length;
  handlerHook = (name, req) => (name === 'document-upload-url' && req.method === 'POST' ? { status: 403, body: { error: 'You do not have permission to upload' } } : undefined);
  const r6 = await confirm('demo.l2', own(p6));
  handlerHook = null;
  ok('refused, nothing saved', r6.body.card && r6.body.card.status === 'refused' && /Nothing was saved\.$/.test(r6.body.card.result.message), r6.body.card && r6.body.card.result);
  ok('  no order written, and no purchase-orders call', (await listOf('turf')).length === n6
    && !calls.some(c => c.name === 'purchase-orders' && c.method === 'POST' && c.mathis && c.mathis.rowSeed === p6.card.id));

  section('T(G)-5: interrupted between the order and its file');
  await quietHour();
  const d7 = await pdfDoc('demo.l2');
  const p7 = await propose('demo.l2', 'propose_purchase_order', createInput(d7), { message: ASK, attachments: [att(d7)] });
  handlerHook = (name, req) => (name === 'documents' && req.method === 'PUT' ? { status: 503, body: { error: 'busy' } } : undefined);
  const r7 = await confirm('demo.l2', own(p7));
  handlerHook = null;
  const items7 = await itemRows(p7.card.id);
  ok('interrupted, saying the order was saved', r7.body.card && r7.body.card.status === 'interrupted' && /^PO-\d{4} was saved\./.test(r7.body.card.result.message), r7.body.card && r7.body.card.result);
  ok('  the order is on the list', (await listOf('turf')).some(o => o.id === items7[0].record_id));
  const k7 = await cancel('demo.l2', own(p7));
  const row7 = await actionRow(p7.card.id);
  ok('Cancel never ends it done or cancelled while the order stands: partial', row7.status === 'partial' && k7.statusCode === 409, [row7.status, k7.statusCode]);
  ok('  and the stored copy is dropped', !items7[1].result.file.ticket || !S3.has(items7[1].result.file.ticket.storageKey));
  // Confirm again after an interruption finishes it.
  await quietHour();
  const d8 = await pdfDoc('demo.l2');
  const p8 = await propose('demo.l2', 'propose_purchase_order', createInput(d8), { message: ASK, attachments: [att(d8)] });
  handlerHook = (name, req) => (name === 'documents' && req.method === 'PUT' ? { status: 503, body: { error: 'busy' } } : undefined);
  await confirm('demo.l2', own(p8));
  handlerHook = null;
  const r8 = await confirm('demo.l2', own(p8));
  const id8 = (await itemRows(p8.card.id))[0].record_id;
  ok('Confirm again attaches the file and ends done, with one order', r8.body.card && r8.body.card.status === 'done'
    && (await listOf('turf')).filter(o => o.id === id8).length === 1, r8.body.card && r8.body.card.result);

  // docs9 TF-1: the order saved, then its library file moved to the trash
  // before Confirm again: partial, saying why, and no "Attach the file
  // again" (a card for that file would be refused the same way).
  section('docs9 TF-1: the file moved to the trash after the order was saved: partial, with no "Attach the file again"');
  await quietHour();
  const dT = await pdfDoc('demo.l2');
  const pT = await propose('demo.l2', 'propose_purchase_order', createInput(dT), { message: ASK, attachments: [att(dT)] });
  handlerHook = (name, req) => (name === 'documents' && req.method === 'PUT' ? { status: 503, body: { error: 'busy' } } : undefined);
  const rT1 = await confirm('demo.l2', own(pT));
  handlerHook = null;
  const itemsT = await itemRows(pT.card.id);
  ok('interrupted after the order was saved', rT1.body.card && rT1.body.card.status === 'interrupted' && (await listOf('turf')).some(o => o.id === itemsT[0].record_id),
    rT1.body.card && rT1.body.card.result);
  const trashed = await library.deleteDoc(sqlP, await authzOf('demo.l2'), dT.id);
  ok('  its library file is then moved to the trash', Boolean(trashed && trashed.trashed), trashed);
  const rT2 = await confirm('demo.l2', own(pT));
  const resT = rT2.body.card && rT2.body.card.result;
  ok('Confirm again: partial, the order stands, and the card says the file is no longer one you can open', rT2.body.card && rT2.body.card.status === 'partial'
    && /^PO-\d{4} was saved; invoice-\d+\.pdf could not be attached\. That file is no longer one you can open\./.test((resT && resT.message) || ''), resT);
  ok('  and offers no "Attach the file again"', Boolean(resT) && !resT.again, resT && resT.again);
  const itT = await itemRows(pT.card.id);
  ok('  and no stored copy is left over', !(itT[1].result.file.ticket && S3.has(itT[1].result.file.ticket.storageKey)));

  section('Interrupted before the order: Cancel takes back the stored copy');
  await quietHour();
  const d9 = await pdfDoc('demo.l2');
  const p9 = await propose('demo.l2', 'propose_purchase_order', createInput(d9), { message: ASK, attachments: [att(d9)] });
  handlerHook = (name, req) => (name === 'purchase-orders' && req.method === 'POST' && req.mathis && req.mathis.rowSeed ? { status: 503, body: { error: 'busy' } } : undefined);
  const r9 = await confirm('demo.l2', own(p9));
  handlerHook = null;
  const items9 = await itemRows(p9.card.id);
  ok('interrupted with nothing saved', r9.body.card && r9.body.card.status === 'interrupted' && !(await listOf('turf')).some(o => o.id === items9[0].record_id), r9.body.card && r9.body.card.result);
  const key9 = items9[1].result.file && items9[1].result.file.ticket && items9[1].result.file.ticket.storageKey;
  ok('  its copy is stored, for Confirm again', Boolean(key9) && S3.has(key9));
  const k9 = await cancel('demo.l2', own(p9));
  ok('Cancel: "Cancelled. Nothing was saved." and the copy is gone', k9.statusCode === 200 && /^Cancelled.*Nothing was saved\.$/.test(k9.body.card.result.message)
    && !S3.has(key9) && !/Nothing was filed/.test(k9.body.card.result.message), [k9.statusCode, k9.body.card && k9.body.card.result]);

  section('The sweep settles a stuck card partial, never done');
  await quietHour();
  const d10 = await pdfDoc('demo.l2');
  const p10 = await propose('demo.l2', 'propose_purchase_order', createInput(d10), { message: ASK, attachments: [att(d10)] });
  const items10 = await itemRows(p10.card.id);
  await call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: items10[0].request.call.body.purchaseOrder });
  await q(`UPDATE mathis_actions SET status = 'executing', confirmed_at = NOW() - INTERVAL '10 minutes', confirmed_by = user_id, attempts = 1 WHERE id = $1`, [p10.card.id]);
  await call(sweepHandler, 'GET', '/api/cron/mathis-actions-sweep', null, null, { authorization: 'Bearer sweep-secret' });
  const row10 = await actionRow(p10.card.id);
  ok('the order landed and the file did not: partial (break: settling by landed() alone)', row10.status === 'partial', row10.status);

  section('Guards at Confirm');
  await quietHour();
  const d11 = await pdfDoc('demo.l2');
  const p11 = await propose('demo.l2', 'propose_purchase_order', createInput(d11), { message: ASK, attachments: [att(d11)] });
  const old = await confirm('demo.l2', own(p11), { caps: OLD });
  ok('an old console\'s Confirm is refused with the out-of-date sentence (a 400, which every tab shows), nothing written', old.statusCode === 400
    && old.body.error === 'This card makes the order and attaches its file. This Mathis tab is out of date: reload the page, then confirm it again.'
    && (await actionRow(p11.card.id)).status === 'proposed');
  const [x1, x2] = await Promise.all([confirm('demo.l2', own(p11)), confirm('demo.l2', own(p11))]);
  const items11 = await itemRows(p11.card.id);
  ok('a double Confirm from two tabs runs once: one order, one file', (await listOf('turf')).filter(o => o.id === items11[0].record_id).length === 1
    && (await docsOf('turf')).filter(d => (d.links || []).some(l => l.t === 'po' && l.id === items11[0].record_id)).length === 1, [x1.statusCode, x2.statusCode]);

  section('T1: who may make one');
  const l1 = await propose('demo.l1', 'propose_purchase_order', createInput(d11), { message: ASK, attachments: [att(d11)] });
  ok('a level 1 is refused with the order\'s sentence', /^Your level does not allow changing purchase orders in that division\./.test(l1.error || ''), l1.error);
  const sl = await propose('demo.sales', 'propose_purchase_order', createInput(d11), { message: ASK, attachments: [att(d11)] });
  ok('a sales login likewise', /^Your level does not allow changing purchase orders in that division\./.test(sl.error || ''), sl.error);
  const oldP = await propose('demo.l2', 'propose_purchase_order', createInput(d11), { message: ASK, attachments: [att(d11)], caps: OLD });
  ok('an old console is never offered `document` (its schema refuses it)', /not in the right shape/.test(oldP.error || ''), oldP.error);

  section('T(G)-8: central purchasing on a Turf order, and on a General order');
  await quietHour();
  const db1 = await pdfDoc('demo.buyer');
  const db2 = await libDoc('demo.buyer', { filename: 'quote-0001.pdf', contentType: 'application/pdf', kind: 'pdf', bytes: PDF('quote 0001 ' + crypto.randomBytes(4).toString('hex')), text: 'Quote 0001' });
  const pb = await propose('demo.buyer', 'propose_purchase_order', createInput(db1, { attach: [{ attached: 1 }, { attached: 2 }] }),
    { message: ASK, attachments: [att(db1), att(db2)] });
  ok('one file a card through the carve-out', pb.card && (pb.card.files || []).length === 1 && (pb.card.notes || []).some(n => /one file per card/i.test(n)), pb.error || (pb.card && pb.card.notes));
  const rb = pb.card ? await confirm('demo.buyer', own(pb)) : { body: {} };
  ok('  done, and no file take-back: "Purchasing cannot take files back: a Turf Management level 3 can."', rb.body.card && rb.body.card.status === 'done'
    && rb.body.card.result.lines.includes('Purchasing cannot take files back: a Turf Management level 3 can.')
    && (rb.body.card.result.files || []).every(f => !(f.trash && f.trash.offered) && !(f.unlink && f.unlink.offered)), rb.body.card && rb.body.card.result);
  const gi = { division: 'purchase_orders', supplier: 'Acme Stone Co.', deliveries: [{ date: '12/01/2026', qty: 12, unit_cost: 40, invoice_num: db1.inv }],
    sources: { 'deliveries.0.qty': String(db1.id) }, document: { attached: 1 } };
  const pg = await propose('demo.buyer', 'propose_purchase_order', gi, { message: 'make a General PO for this', attachments: [att(db1)] });
  ok('a General order by the same login: its own role, Quarry-style words (no Documents tab)', pg.card && pg.card.kind === 'po.create.files'
    && (pg.card.sections || []).some(s => s.key === 'where' && s.items.some(i => i === 'invoice-4471.pdf: on the order\'s paperclip and on this delivery.')), pg.error || (pg.card && pg.card.sections));

  section('T(G)-9: a colleague\'s narrower library quote');
  await quietHour();
  const quote = await libDoc('demo.l3', { filename: 'quote-0001.pdf', contentType: 'application/pdf', kind: 'pdf', visibility: 'division', division: 'turf', minLevel: 'basic',
    bytes: PDF('quote ' + crypto.randomBytes(4).toString('hex')), text: 'Sample Aggregates quote 0001' });
  const msgQ = 'make a PO for quote-0001.pdf on Turf Job 1001, code 200, supplier Sample Aggregates';
  const qi = { division: 'turf', job: '1001', cost_code: '200', supplier: 'Sample Aggregates', document: { title: 'quote-0001.pdf' } };
  const pq = await propose('demo.l2', 'propose_purchase_order', qi, { message: msgQ });
  ok('a level 2 not its owner: the order without the file, and the line naming its limits', pq.card && pq.card.kind === 'po.create'
    && (pq.card.notes || []).some(n => /^quote-0001\.pdf is limited to .+ in the library, so it was left off\. Its owner or a level 3 can attach it\.$/.test(n)), pq.error || (pq.card && pq.card.notes));
  const po3 = await propose('demo.l3', 'propose_purchase_order', qi, { message: msgQ });
  ok('its owner gets the tick box', po3.card && po3.card.kind === 'po.create.files' && po3.card.ack && po3.card.ack.key === 'audience', po3.error || (po3.card && po3.card.ack));
  if (po3.card) {
    const noTick = await confirm('demo.l3', own(po3));
    ok('  and Confirm without it is refused, nothing written', noTick.statusCode === 400 && (await actionRow(po3.card.id)).status === 'proposed', [noTick.statusCode, noTick.body.error]);
  }
  await q("UPDATE mathis_library_docs SET min_level = 'full' WHERE id = $1", [quote.id]);
  const pq2 = await propose('demo.l2', 'propose_purchase_order', qi, { message: msgQ });
  ok('a file the level 2 cannot read: "No file of that name is in the library you can read.", no file section, no limits line', pq2.card && pq2.card.kind === 'po.create'
    && (pq2.card.notes || []).includes('No file of that name is in the library you can read.') && !(pq2.card.sections || []).some(s => s.key === 'where')
    && !JSON.stringify(pq2.card).includes('limited to'), pq2.error || (pq2.card && pq2.card.notes));

  section('T(G)-11: an invoice already booked');
  await quietHour();
  await call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: { id: 'po118', po_number: 'PO-0118', supplier: 'Acme Stone Co.', status: 'pending',
    date_created: '2026-12-01', project_id: 'j3003', cost_code: '300', sub_code: '', title: 'Topsoil', notes: '',
    lines: [{ id: 'l118', date: '2026-12-01', qty: 5, unit_cost: 10, invoice_num: ' 4999' }] } });
  const d12 = await pdfDoc('demo.l2', { inv: '4999' });
  const p12 = await propose('demo.l2', 'propose_purchase_order', createInput(d12), { message: ASK, attachments: [att(d12)] });
  ok('the card says where it is booked and asks for the box', p12.card && rowsOf(own(p12)).some(r => r.key === 'already' && r.after === 'Invoice 4999 from Acme Stone Co. is already on PO-0118 (delivery of 12/1).')
    && p12.card.again && p12.card.again.label === 'Book it again anyway', p12.error || (p12.card && rowsOf(own(p12))));
  if (p12.card) {
    const n12 = await confirm('demo.l2', own(p12));
    ok('  Confirm without it: refused, nothing written', n12.statusCode === 400 && n12.body.error === 'Tick the box to book invoice 4999 again, then confirm.'
      && (await actionRow(p12.card.id)).status === 'proposed', [n12.statusCode, n12.body.error]);
    const y12 = await confirm('demo.l2', own(p12), { acks: ['again'] });
    ok('  ticked: done', y12.statusCode === 200, [y12.statusCode, y12.body.error]);
  }

  section('A delivery on a named order: enter, attach, or asked');
  await quietHour();
  const named = { id: 'po120', po_number: 'PO-0120', supplier: 'Sample Aggregates', status: 'pending', date_created: '2026-12-01', project_id: 'j1001', cost_code: '200', sub_code: '',
    title: 'Stone', notes: '', lines: [] };
  await call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: named });
  const SAMPLE = 'SAMPLE AGGREGATES Invoice 5120 Date 12/02/2026 Stone 12 tons @ 40.00 = 480.00 Total $480.00';
  const d13 = await pdfDoc('demo.l2', { text: SAMPLE });
  const ci = msg => ({ division: 'turf', po: 'PO-0120', deliveries: { add: [{ date: '12/02/2026', qty: 12, unit_cost: 40, invoice_num: '5120' }] },
    sources: { 'deliveries.add.0.qty': String(d13.id) }, document: { attached: 1 } });
  const pe = await propose('demo.l2', 'propose_purchase_order_change', ci(), { message: 'enter this invoice on PO-0120', attachments: [att(d13)] });
  ok('"enter this invoice on PO-0120" makes po.delivery.files', pe.card && pe.card.kind === 'po.delivery.files', pe.error || (pe.card && pe.card.kind));
  const pa = await propose('demo.l2', 'propose_purchase_order_change', ci(), { message: 'attach this to PO-0120', attachments: [att(d13)] });
  ok('"attach this to PO-0120" makes po.attach', pa.card && pa.card.kind === 'po.attach', pa.error || (pa.card && pa.card.kind));
  const pu = await propose('demo.l2', 'propose_purchase_order_change', ci(), { message: 'add this invoice to PO-0120', attachments: [att(d13)] });
  ok('"add this invoice to PO-0120" is one question with two buttons', pu.card && pu.card.status === 'needs' && (pu.card.needs.choices || []).length === 2, pu.error || (pu.card && pu.card.needs));
  if (pe.card) {
    const re = await confirm('demo.l2', own(pe));
    const ord = (await listOf('turf')).find(o => o.id === 'po120');
    const doc = (await docsOf('turf')).find(d => (d.links || []).some(l => l.t === 'po' && l.id === 'po120'));
    ok('  one Confirm: the delivery on PO-0120 and the file on it and its delivery', re.statusCode === 200 && ord && ord.lines.length === 1 && doc
      && doc.links.some(l => l.t === 'po_line'), [re.statusCode, re.body.error]);
  }

  section('Storage not configured: refused at proposal');
  const saved = process.env.S3_BUCKET;
  delete process.env.S3_BUCKET;
  const ps = await propose('demo.l2', 'propose_purchase_order', createInput(d11), { message: ASK, attachments: [att(d11)] });
  process.env.S3_BUCKET = saved;
  ok('"Files can\'t be stored on this server right now. The order can be made without the file."', /^Files can't be stored on this server right now\. The order can be made without the file\./.test(ps.error || ''), ps.error);
}

// ── The later sections: each on its own ────────────────────────────────────
const rowsOfCard = c => (c.blocks || []).flatMap(b => b.rows || []);
let poSeq = 200;
const anOrder = (o) => {
  const n = ++poSeq;
  // Numbered apart from the PO-#### numbers cards are given.
  return Object.assign({ id: `po${n}`, po_number: `SUP-${n}`, supplier: 'Acme Stone Co.', status: 'pending', date_created: '2026-12-01',
    project_id: 'j3003', cost_code: '300', sub_code: '', title: 'Topsoil', notes: '', lines: [] }, o || {});
};
const bookOn = (inv, o) => call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: anOrder(Object.assign({
  lines: [{ id: `l${poSeq + 1}`, date: '2026-12-01', qty: 12, unit_cost: 40, invoice_num: inv }] }, o || {})) });
const holding = async inv => (await listOf('turf')).filter(o => (o.lines || []).some(l => String(l.invoice_num).trim() === String(inv)));
async function asRoles(user, roles, fn) {
  const keep = TOKENS[user];
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]);
  TOKENS[user] = token(user, roles);
  try { return await fn(); } finally {
    TOKENS[user] = keep;
    await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(PEOPLE[user].roles), IDS[user]]);
  }
}
const failPoWrite = (status, body, thenFail) => (name, req) => (name === 'purchase-orders' && req.method === 'POST' && req.mathis && req.mathis.rowSeed
  ? { status, body, thenFail } : undefined);
const keyOf = it => it && it.result && it.result.file && it.result.file.ticket && it.result.file.ticket.storageKey;

const LATER = {
  async budget() {
    section('The hourly file budget counts files, never the order');
    await quietHour();
    for (let i = 0; i < 99; i++) {
      await q("INSERT INTO mathis_action_log (company_code, action_id, event, user_id, username, division, detail) VALUES ($1, 'budget-x', 'filed', $2, 'demo.l2', 'turf', '{\"size\":1}'::jsonb)", [CO, IDS['demo.l2']]);
    }
    const d = await pdfDoc('demo.l2');
    const p = await propose('demo.l2', 'propose_purchase_order', createInput(d), { message: ASK, attachments: [att(d)] });
    const r = p.card ? await confirm('demo.l2', own(p)) : { statusCode: 0, body: { error: p.error } };
    await q("DELETE FROM mathis_action_log WHERE company_code = $1 AND action_id = 'budget-x'", [CO]);
    ok('one file with 99 filed this hour is the 100th: confirmed (break: the order counted as a file, 429)', r.statusCode === 200 && r.body.card.status === 'done', [r.statusCode, r.body.error]);
  },

  async supersede() {
    section('A plain order card and the same order with its file replace each other');
    await quietHour();
    const d = await pdfDoc('demo.l2');
    const plainIn = createInput(d); delete plainIn.document; delete plainIn.invoice_total; delete plainIn.sources.invoice_total;
    const p1 = await propose('demo.l2', 'propose_purchase_order', plainIn, { message: ASK, attachments: [att(d)] });
    const p2 = await propose('demo.l2', 'propose_purchase_order', createInput(d), { message: `${ASK} and attach the invoice`, thread: p1.thread, attachments: [att(d)] });
    ok('the order card, then the one with its file: the first is replaced (never two orders from two Confirms)', p1.card && p1.card.kind === 'po.create' && p2.card
      && p2.card.kind === 'po.create.files' && (await actionRow(p1.card.id)).status === 'superseded', [p1.card && p1.card.kind, p2.card && p2.card.kind, p1.card && (await actionRow(p1.card.id)).status]);
    const p3 = await propose('demo.l2', 'propose_purchase_order', plainIn, { message: `${ASK}, without the file`, thread: p1.thread, attachments: [att(d)] });
    ok('  and the other way round', p3.card && p3.card.kind === 'po.create' && (await actionRow(p2.card.id)).status === 'superseded', p3.error || (await actionRow(p2.card.id)).status);
  },

  async bookedWhileWaiting() {
    section('An invoice booked on the page after the card was made');
    await quietHour();
    const d = await pdfDoc('demo.l2');
    const p = await propose('demo.l2', 'propose_purchase_order', createInput(d), { message: ASK, attachments: [att(d)] });
    await bookOn(d.inv);
    const r = await confirm('demo.l2', own(p));
    const row = await actionRow(p.card.id);
    ok('Confirm finds it: the line and the box added, nothing written (two tabs)', r.statusCode === 409 && /is already on SUP-\d+/.test(r.body.error || '')
      && row.status === 'proposed' && row.card.again && (await holding(d.inv)).length === 1, [r.statusCode, r.body.error, row.status]);
    const y = await confirm('demo.l2', own(p), { acks: ['again'] });
    ok('  ticked: done, the invoice on two orders as asked', y.statusCode === 200 && (await holding(d.inv)).length === 2, [y.statusCode, y.body.error]);

    section('An invoice booked while the card was interrupted before its order');
    await quietHour();
    const e = await pdfDoc('demo.l2');
    const pe = await propose('demo.l2', 'propose_purchase_order', createInput(e), { message: ASK, attachments: [att(e)] });
    handlerHook = failPoWrite(503, { error: 'busy' });
    const first = await confirm('demo.l2', own(pe));
    handlerHook = null;
    await bookOn(e.inv);
    const again = await confirm('demo.l2', own(pe));
    ok('Confirm again waits for "Book it again anyway", nothing written', first.body.card && first.body.card.status === 'interrupted'
      && again.statusCode === 409 && /is already on SUP-\d+/.test(again.body.error || '') && (await holding(e.inv)).length === 1
      && (await actionRow(pe.card.id)).card.again, [again.statusCode, again.body.error, (await holding(e.inv)).map(o => o.po_number)]);
    const ye = await confirm('demo.l2', own(pe), { acks: ['again'] });
    ok('  ticked: done', ye.statusCode === 200 && ye.body.card.status === 'done', [ye.statusCode, ye.body.error]);

    section('The number taken as well: the card goes stale, never first asks for the box');
    await quietHour();
    const f = await pdfDoc('demo.l2');
    const pf = await propose('demo.l2', 'propose_purchase_order', createInput(f), { message: ASK, attachments: [att(f)] });
    const num = (await itemRows(pf.card.id))[0].after.po_number;
    await bookOn(f.inv, { po_number: num });
    const rf = await confirm('demo.l2', own(pf));
    ok('stale with "Ask again", never "Tick the box"', rf.body.card && rf.body.card.status === 'stale' && !/Tick the box/.test(JSON.stringify(rf.body)),
      [rf.statusCode, rf.body.error, rf.body.card && rf.body.card.status]);
  },

  async twoAtOnce() {
    section('Two cards booking the same invoice at the same moment');
    await quietHour();
    // Deliveries on two named orders: no new number for the write to find taken.
    const oa = anOrder({ supplier: 'Sample Aggregates', project_id: 'j1001', cost_code: '200', title: 'Stone' });
    const ob = anOrder({ supplier: 'Sample Aggregates', project_id: 'j1001', cost_code: '200', title: 'Stone' });
    for (const o of [oa, ob]) await call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: o });
    const d = await pdfDoc('demo.l2', { inv: '5400', text: 'SAMPLE AGGREGATES Invoice 5400 Date 12/02/2026 Stone 12 tons @ 40.00 = 480.00 Total $480.00' });
    const ci = o => ({ division: 'turf', po: o.po_number, deliveries: { add: [{ date: '12/02/2026', qty: 12, unit_cost: 40, invoice_num: '5400' }] },
      sources: { 'deliveries.add.0.qty': String(d.id) }, document: { attached: 1 } });
    const a = await propose('demo.l2', 'propose_purchase_order_change', ci(oa), { message: `enter this invoice on ${oa.po_number}`, attachments: [att(d)] });
    const b = await propose('demo.l2', 'propose_purchase_order_change', ci(ob), { message: `enter this invoice on ${ob.po_number}`, attachments: [att(d)] });
    ok('two delivery cards, one on each order', a.card && b.card && a.card.kind === 'po.delivery.files' && b.card.kind === 'po.delivery.files', a.error || b.error);
    if (!a.card || !b.card) return;
    const [ra, rb] = await Promise.all([confirm('demo.l2', own(a)), confirm('demo.l2', own(b))]);
    const rows = [await actionRow(a.card.id), await actionRow(b.card.id)];
    const st = rows.map(r => r.status).sort();
    const said = [ra, rb].map(r => (r.body.card && r.body.card.result && r.body.card.result.message) || r.body.error || '');
    // The later Confirm waits: stopped in its run (interrupted, saying so),
    // or, had the first finished before it began, sent back for the box.
    const waited = (st[0] === 'done' && st[1] === 'interrupted' && said.some(m => /being booked on another card right now|is already on SUP-\d+/.test(m) && /Nothing was saved yet\./.test(m)))
      || (st[0] === 'done' && st[1] === 'proposed' && said.some(m => /is already on SUP-\d+/.test(m)));
    ok('one order holds the invoice; the other card waits, saying so (break: both booked)', (await holding('5400')).length === 1 && waited,
      [st, said, (await holding('5400')).map(o => o.po_number)]);
    const late = rows[0].status === 'done' ? b : a;
    const again = await confirm('demo.l2', own(late));
    // Either answer asks for the box: the line found now (409), or, when the
    // first card finished before this one's guard and the box is already on
    // it, the box alone (400).
    const asksBox = (again.statusCode === 409 && /is already on SUP-\d+/.test(again.body.error || ''))
      || (again.statusCode === 400 && again.body.error === 'Tick the box to book invoice 5400 again, then confirm.');
    const lateRow = await actionRow(late.card.id);
    ok('  its Confirm again asks for the box, nothing more written', asksBox
      && (await holding('5400')).length === 1 && lateRow.status !== 'done', [again.statusCode, again.body.error, lateRow.status]);
  },

  async levelAtConfirm() {
    section('The level checked again at Confirm');
    await quietHour();
    const d = await pdfDoc('demo.l2');
    const p = await propose('demo.l2', 'propose_purchase_order', createInput(d), { message: ASK, attachments: [att(d)] });
    const n = (await listOf('turf')).length; const c0 = calls.length;
    const r = await asRoles('demo.l2', { turf: 'level1', quarry: 'level2' }, () => confirm('demo.l2', own(p)));
    const after = calls.slice(c0).map(c => `${c.name} ${c.method}`);
    ok('lowered to level 1: refused in the order\'s words, no copy stored, no order (break: the level not checked at Confirm)', r.body.card && r.body.card.status === 'refused'
      && /Your level does not allow changing purchase orders in that division\./.test(r.body.card.result.message) && (await listOf('turf')).length === n
      && !after.some(x => /document-upload-url POST|purchase-orders POST/.test(x)), [r.statusCode, r.body.card && r.body.card.result, after]);
    const e = await pdfDoc('demo.l2');
    const pe = await propose('demo.l2', 'propose_purchase_order', createInput(e), { message: ASK, attachments: [att(e)] });
    await bookOn(e.inv);
    const re = await asRoles('demo.l2', { turf: 'level1', quarry: 'level2' }, () => confirm('demo.l2', own(pe)));
    ok('  the level first: never "tick the box" to a login that may not book it', re.body.card && re.body.card.status === 'refused'
      && /Your level does not allow/.test(re.body.card.result.message) && !/Tick the box/.test(JSON.stringify(re.body)), [re.statusCode, re.body.error, re.body.card && re.body.card.status]);

    section('Asked by a login that may not make the order: refused before any question about the file');
    // Two of the level 1's own files share a name: the picker would ask which.
    for (let i = 0; i < 2; i++) {
      await libDoc('demo.l1', { filename: 'same-name.pdf', contentType: 'application/pdf', kind: 'pdf', bytes: PDF(`same name ${i} ${crypto.randomBytes(4).toString('hex')}`), text: `Note ${i}` });
    }
    const pl = await propose('demo.l1', 'propose_purchase_order', { division: 'turf', job: '1001', cost_code: '200', document: { title: 'same-name.pdf' } },
      { message: 'make a PO for same-name.pdf on Turf Job 1001, code 200' });
    ok('a level 1: the order\'s sentence, never "Which same-name.pdf?" first', /^Your level does not allow changing purchase orders in that division\./.test(pl.error || '')
      && !(pl.card && pl.card.status === 'needs'), pl.error || (pl.card && [pl.card.status, pl.card.needs]));
    const ps = await propose('demo.sales', 'propose_purchase_order_change', { division: 'turf', po: 'PO-0120', document: { earlier: 'the invoice' } },
      { message: 'enter the invoice I sent on PO-0120' });
    ok('  a sales login asking for a delivery: the same sentence', /^Your level does not allow changing purchase orders in that division\./.test(ps.error || ''),
      ps.error || (ps.card && [ps.card.status, ps.card.needs]));
  },

  async libraryAtConfirm() {
    section('A library file changed, or narrowed, after the card was made');
    await quietHour();
    const own2 = await libDoc('demo.l2', { filename: 'invoice-4800.pdf', contentType: 'application/pdf', kind: 'pdf', bytes: PDF(`${invoiceText('4800')} ${crypto.randomBytes(4).toString('hex')}`), text: invoiceText('4800') });
    own2.inv = '4800';
    const p = await propose('demo.l2', 'propose_purchase_order', createInput(own2, { document: { library_id: own2.id } }), { message: `${ASK}, from invoice-4800.pdf`, seen: [own2.id] });
    const n = (await listOf('turf')).length;
    await q('UPDATE mathis_library_docs SET sha256 = $1, size_bytes = size_bytes + 1 WHERE id = $2', ['0'.repeat(64), own2.id]);
    const r = p.card ? await confirm('demo.l2', own(p)) : { body: { error: p.error } };
    ok('changed: stale, nothing written (break: the stored file\'s print not checked)', r.body.card && r.body.card.status === 'stale' && (await listOf('turf')).length === n,
      [r.statusCode, r.body.error, r.body.card && r.body.card.result]);

    const shared = await libDoc('demo.l3', { filename: 'quote-0002.pdf', contentType: 'application/pdf', kind: 'pdf', visibility: 'division', division: 'turf', minLevel: 'sales',
      bytes: PDF('quote 0002 ' + crypto.randomBytes(4).toString('hex')), text: 'Sample Aggregates quote 0002' });
    const msg = 'make a PO for quote-0002.pdf on Turf Job 1001, code 200, supplier Sample Aggregates';
    const ps = await propose('demo.l2', 'propose_purchase_order', { division: 'turf', job: '1001', cost_code: '200', supplier: 'Sample Aggregates', document: { title: 'quote-0002.pdf' } }, { message: msg });
    ok('a colleague\'s file open to sales in Turf: one card, no box', ps.card && ps.card.kind === 'po.create.files' && !ps.card.ack, ps.error || (ps.card && [ps.card.kind, ps.card.ack]));
    await q("UPDATE mathis_library_docs SET min_level = 'basic' WHERE id = $1", [shared.id]);
    const n2 = (await listOf('turf')).length;
    const rs = ps.card ? await confirm('demo.l2', own(ps)) : { body: {} };
    ok('  narrowed before Confirm: refused with its limits, nothing written (break: the audience not checked at Confirm)', rs.body.card && rs.body.card.status === 'refused'
      && /limited to/.test(rs.body.card.result.message) && (await listOf('turf')).length === n2, [rs.statusCode, rs.body.card && rs.body.card.result]);
  },

  async carveOut() {
    section('Two files by its own role, then only the purchasing carve-out');
    await quietHour();
    const d = await pdfDoc('demo.both');
    const extra = await libDoc('demo.both', { filename: 'quote-0005.pdf', contentType: 'application/pdf', kind: 'pdf', bytes: PDF('quote 0005 ' + crypto.randomBytes(4).toString('hex')), text: 'Quote 0005' });
    const p = await propose('demo.both', 'propose_purchase_order', createInput(d, { attach: [{ attached: 1 }, { attached: 2 }] }), { message: ASK, attachments: [att(d), att(extra)] });
    ok('a Turf level 2: both files on one card', p.card && (p.card.files || []).length === 2, p.error || (p.card && p.card.files));
    const n = (await listOf('turf')).length;
    const r = p.card ? await asRoles('demo.both', { purchase_orders: 'level2' }, () => confirm('demo.both', own(p))) : { body: {} };
    ok('  the Turf role gone before Confirm: stale, "Your level now files one file per card here.", nothing written', r.body.card && r.body.card.status === 'stale'
      && r.body.card.result.message.includes('Your level now files one file per card here.') && (await listOf('turf')).length === n, [r.statusCode, r.body.card && r.body.card.result]);

    section('Two files, the second fails to attach: partial');
    await quietHour();
    const e = await pdfDoc('demo.l2');
    const e2 = await libDoc('demo.l2', { filename: 'quote-0006.pdf', contentType: 'application/pdf', kind: 'pdf', bytes: PDF('quote 0006 ' + crypto.randomBytes(4).toString('hex')), text: 'Quote 0006' });
    const pe = await propose('demo.l2', 'propose_purchase_order', createInput(e, { attach: [{ attached: 1 }, { attached: 2 }] }), { message: ASK, attachments: [att(e), att(e2)] });
    handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' && JSON.stringify(req.body || {}).includes('quote-0006') ? { status: 400, body: { error: 'That folder was removed.' } } : undefined);
    const re = pe.card ? await confirm('demo.l2', own(pe)) : { body: {} };
    handlerHook = null;
    ok('one file on, one not: partial, never done', pe.card && (pe.card.files || []).length === 2 && re.body.card && re.body.card.status === 'partial',
      pe.error || [re.statusCode, re.body.card && re.body.card.status, re.body.card && re.body.card.result && re.body.card.result.message]);
  },

  async undoWindow() {
    section('The order\'s Undo: 24 hours from when the card finished, on a finished card only');
    await quietHour();
    const d = await pdfDoc('demo.l3');
    const p = await propose('demo.l3', 'propose_purchase_order', createInput(d), { message: ASK, attachments: [att(d)] });
    const r = await confirm('demo.l3', own(p));
    ok('done', r.statusCode === 200, [r.statusCode, r.body.error]);
    await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '23 hours' WHERE id = $1", [p.card.id]);
    const row = await actionRow(p.card.id);
    const v = actions.execute.clientCard(row, await authzOf('demo.l3'));
    const fin = new Date(row.finished_at).getTime();
    ok('read 23 hours later: offered until 24 hours after it finished (break: 24 hours from the read)', v.result.undo && v.result.undo.offered
      && Math.abs(Date.parse(v.result.undo.until) - (fin + 24 * 3600e3)) < 5000, v.result.undo);
    await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [p.card.id]);
    const v2 = actions.execute.clientCard(await actionRow(p.card.id), await authzOf('demo.l3'));
    ok('25 hours later: not offered, saying the time is up', v2.result.undo && v2.result.undo.offered === false && /24 hours, and that time is up/.test(v2.result.undo.note || ''), v2.result.undo);
    const u = await undo('demo.l3', own(p), { mode: 'order' });
    ok('  and refused if asked', u.statusCode === 409 && u.body.error === 'Undo was offered for 24 hours, and that time is up.', [u.statusCode, u.body.error]);

    section('The order changed since: no Undo');
    await quietHour();
    const e = await pdfDoc('demo.l3');
    const pe = await propose('demo.l3', 'propose_purchase_order', createInput(e), { message: ASK, attachments: [att(e)] });
    const re = await confirm('demo.l3', own(pe));
    const id = (await itemRows(pe.card.id))[0].record_id;
    const key = `${CO}:fct_purchase_orders:turf`;
    const lst = (await q('SELECT value FROM app_data WHERE key = $1', [key]))[0].value;
    lst.forEach(o => { if (o.id === id) { o.supplier = 'Sample Aggregates'; (o.lines || []).forEach(l => { l.qty = 13; }); } });
    await q('UPDATE app_data SET value = $1::jsonb WHERE key = $2', [JSON.stringify(lst), key]);
    const ue = await undo('demo.l3', re.body.card ? Object.assign({}, re.body.card, { thread: pe.thread }) : own(pe), { mode: 'order' });
    ok('"changed since, so Undo is no longer offered"', ue.statusCode === 409 && /changed since, so Undo is no longer offered/.test(ue.body.error || ''), [ue.statusCode, ue.body.error]);

    section('An interrupted card whose order was saved: no order Undo yet; seq 1 is the order\'s');
    await quietHour();
    const f = await pdfDoc('demo.l3');
    const pf = await propose('demo.l3', 'propose_purchase_order', createInput(f), { message: ASK, attachments: [att(f)] });
    handlerHook = (name, req) => (name === 'documents' && req.method === 'PUT' ? { status: 503, body: { error: 'busy' } } : undefined);
    const rf = await confirm('demo.l3', own(pf));
    handlerHook = null;
    const uf = await undo('demo.l3', own(pf), { mode: 'order' });
    ok('interrupted: "There is nothing to undo on this card." (break: a delete card while it is still filing)', rf.body.card && rf.body.card.status === 'interrupted'
      && uf.statusCode === 409 && uf.body.error === 'There is nothing to undo on this card.', [rf.body.card && rf.body.card.status, uf.statusCode, uf.body.error]);
    const g = await pdfDoc('demo.l2');
    const pg = await propose('demo.l2', 'propose_purchase_order', createInput(g), { message: ASK, attachments: [att(g)] });
    await confirm('demo.l2', own(pg));
    const us = await undo('demo.l2', own(pg), { seq: 1 });
    ok('an undo of seq 1 is the order\'s: the level 2 sentence, never a file take-back', us.statusCode === 403 && /^Undo is not available at your level\./.test(us.body.error || ''), [us.statusCode, us.body.error]);
  },

  async storedCopies() {
    section('The order number taken after the file was stored: stale, the copy dropped');
    await quietHour();
    const d = await pdfDoc('demo.l2');
    const p = await propose('demo.l2', 'propose_purchase_order', createInput(d), { message: ASK, attachments: [att(d)] });
    handlerHook = failPoWrite(409, { error: 'Changed', reason: 'number-taken' });
    const r = await confirm('demo.l2', own(p));
    handlerHook = null;
    const k = keyOf((await itemRows(p.card.id))[1]);
    ok('stale with "Ask again", and no stored copy left (break: the copy kept)', r.body.card && r.body.card.status === 'stale' && /Ask again/.test(r.body.card.result.message)
      && Boolean(k) && !S3.has(k), [r.body.card && r.body.card.status, k, k && S3.has(k)]);

    section('The sweep drops the copy of a card interrupted before its order');
    await quietHour();
    const e = await pdfDoc('demo.l2');
    const pe = await propose('demo.l2', 'propose_purchase_order', createInput(e), { message: ASK, attachments: [att(e)] });
    handlerHook = failPoWrite(503, { error: 'busy' });
    await confirm('demo.l2', own(pe));
    handlerHook = null;
    const ke = keyOf((await itemRows(pe.card.id))[1]);
    await q("UPDATE mathis_actions SET confirmed_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [pe.card.id]);
    await call(sweepHandler, 'GET', '/api/cron/mathis-actions-sweep', null, null, { authorization: 'Bearer sweep-secret' });
    ok('cancelled, its copy gone', (await actionRow(pe.card.id)).status === 'cancelled' && Boolean(ke) && !S3.has(ke), [(await actionRow(pe.card.id)).status, ke && S3.has(ke)]);

    section('The order saved, its answer lost: Confirm again finds it, never writes it twice');
    await quietHour();
    const f = await pdfDoc('demo.l2');
    const pf = await propose('demo.l2', 'propose_purchase_order', createInput(f), { message: ASK, attachments: [att(f)] });
    handlerHook = failPoWrite(503, { error: 'busy' }, true);
    const rf = await confirm('demo.l2', own(pf));
    handlerHook = null;
    const idf = (await itemRows(pf.card.id))[0].record_id;
    const rf2 = await confirm('demo.l2', own(pf));
    ok('done, with one order of that id and one of the invoice', rf.body.card && rf.body.card.status === 'interrupted' && rf2.body.card && rf2.body.card.status === 'done'
      && (await listOf('turf')).filter(o => o.id === idf).length === 1 && (await holding(f.inv)).length === 1,
    [rf.body.card && rf.body.card.status, rf2.statusCode, rf2.body.card && rf2.body.card.status, rf2.body.error]);
  },

  async namesMasked() {
    section('A file\'s name in the change log: the asker\'s alone until it is filed');
    await quietHour();
    const memo = await libDoc('demo.l2', { filename: 'private-memo-7.pdf', contentType: 'application/pdf', kind: 'pdf', bytes: PDF(`${invoiceText('4901')} ${crypto.randomBytes(4).toString('hex')}`), text: invoiceText('4901') });
    memo.inv = '4901';
    const p = await propose('demo.l2', 'propose_purchase_order', createInput(memo), { message: ASK, attachments: [att(memo)] });
    ok('the card names it for its asker', p.card && JSON.stringify(own(p)).includes('private-memo-7.pdf'), p.error);
    await cancel('demo.l2', own(p));
    const log = await call(actHandler, 'GET', '/api/ai/mathis-actions?log=division&division=turf', null, 'demo.admin');
    const entry = (log.body.actions || []).find(a => a.id === p.card.id);
    ok('a Turf admin\'s change log never shows it: not in the title, a row, a "read from" label, or where it goes', log.statusCode === 200 && Boolean(entry)
      && !/private-memo-7/.test(JSON.stringify(entry)) && /a file from demo\.l2's Mathis library/.test(entry.card.title), entry && entry.card && [entry.card.title, rowsOfCard(entry.card)]);
    const mine = await call(actHandler, 'GET', `/api/ai/mathis-actions?id=${p.card.id}&thread=${p.thread}`, null, 'demo.l2');
    ok('  its asker still reads it', JSON.stringify(mine.body).includes('private-memo-7.pdf'), mine.statusCode);

    section('A plain order card that left a file off: its note is the asker\'s');
    const q2 = await libDoc('demo.l3', { filename: 'quote-0008.pdf', contentType: 'application/pdf', kind: 'pdf', visibility: 'division', division: 'turf', minLevel: 'basic',
      bytes: PDF('quote 0008 ' + crypto.randomBytes(4).toString('hex')), text: 'Sample Aggregates quote 0008' });
    const pq = await propose('demo.l2', 'propose_purchase_order', { division: 'turf', job: '1001', cost_code: '200', supplier: 'Sample Aggregates', document: { title: 'quote-0008.pdf' } },
      { message: 'make a PO for quote-0008.pdf on Turf Job 1001, code 200, supplier Sample Aggregates' });
    ok('the order without the file, its note naming it', pq.card && pq.card.kind === 'po.create' && (pq.card.notes || []).some(n => n.includes('quote-0008.pdf')), pq.error || (pq.card && pq.card.notes));
    const log2 = await call(actHandler, 'GET', '/api/ai/mathis-actions?log=division&division=turf', null, 'demo.admin');
    const e2 = (log2.body.actions || []).find(a => pq.card && a.id === pq.card.id);
    ok('  the change log leaves that note out', Boolean(e2) && !/quote-0008/.test(JSON.stringify(e2)), e2 && e2.card && e2.card.notes);
    void q2;

    section('The Undo card of an order whose file was left off never names the file');
    await quietHour();
    const memo2 = await libDoc('demo.l3', { filename: 'private-memo-8.pdf', contentType: 'application/pdf', kind: 'pdf', bytes: PDF(`${invoiceText('4902')} ${crypto.randomBytes(4).toString('hex')}`), text: invoiceText('4902') });
    memo2.inv = '4902';
    const pm = await propose('demo.l3', 'propose_purchase_order', createInput(memo2), { message: ASK, attachments: [att(memo2)] });
    handlerHook = (name, req) => (name === 'documents' && req.method === 'POST' ? { status: 400, body: { error: 'That folder was removed.' } } : undefined);
    await confirm('demo.l3', own(pm));
    handlerHook = null;
    const um = await undo('demo.l3', own(pm), { mode: 'order' });
    ok('partial, and its order Undo opens a delete card', um.statusCode === 200 && um.body.card && um.body.card.kind === 'po.delete', [um.statusCode, um.body.error]);
    if (um.body.card) {
      const urow = await actionRow(um.body.card.id);
      ok('  whose stored words do not name the file', !/private-memo-8/.test(JSON.stringify(urow.card)) && !/private-memo-8/.test(String(urow.source_text || '')), urow.card.title);
      const log3 = await call(actHandler, 'GET', '/api/ai/mathis-actions?log=division&division=turf', null, 'demo.admin');
      const e3 = (log3.body.actions || []).find(a => a.id === pm.card.id);
      ok('  and the change log shows the partial card without it', Boolean(e3) && !/private-memo-8/.test(JSON.stringify(e3)), e3 && e3.card && e3.card.title);
    }
  },

  async printedPo() {
    section('A PO number printed on the file is offered, never taken');
    await quietHour();
    const ord = anOrder({ po_number: 'PO-7777', supplier: 'Sample Aggregates', project_id: 'j1001', cost_code: '200', title: 'Stone' });
    await call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: ord });
    const TXT = `SAMPLE AGGREGATES\nInvoice 5300\n${ord.po_number}\nDate 12/02/2026\nStone 12 tons @ 40.00 = 480.00\nTotal $480.00`;
    const d = await pdfDoc('demo.l2', { text: TXT, inv: '5300' });
    const ci = { division: 'turf', po: ord.po_number, deliveries: { add: [{ date: '12/02/2026', qty: 12, unit_cost: 40, invoice_num: '5300' }] },
      sources: { 'deliveries.add.0.qty': String(d.id) }, document: { attached: 1 } };
    const p = await propose('demo.l2', 'propose_purchase_order_change', ci, { message: 'enter this invoice', attachments: [att(d)] });
    ok('asked, with the printed number as a button', p.card && p.card.status === 'needs' && /^The file prints PO-7777\. Is that the order it goes on\?/.test(p.card.needs.question || '')
      && (p.card.needs.choices || []).some(c => c.value === ord.po_number), p.error || (p.card && [p.card.status, p.card.needs]));
    if (p.card && p.card.status === 'needs') {
      const p2 = await propose('demo.l2', 'propose_purchase_order_change', ci, { message: ord.po_number, thread: p.thread, attachments: [] });
      ok('  the button\'s answer makes the card', p2.card && p2.card.kind === 'po.delivery.files' && p2.card.status !== 'needs', p2.error || (p2.card && [p2.card.kind, p2.card.status, p2.card.needs]));
      if (p2.card) ok('  its figures read "(earlier message)": the file came with the question', rowsOfCard(own(p2)).some(r => /read from invoice-4471\.pdf \(earlier message\)/.test(r.source || '')), rowsOfCard(own(p2)));
    }
  },

  async answerTurn() {
    section('The answer to "Enter it, or just attach it?": the file came with the question');
    await quietHour();
    const ord = anOrder({ supplier: 'Sample Aggregates', project_id: 'j1001', cost_code: '200', title: 'Stone' });
    await call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: ord });
    const d = await pdfDoc('demo.l2', { inv: '5500', text: 'SAMPLE AGGREGATES Invoice 5500 Date 12/02/2026 Stone 12 tons @ 40.00 = 480.00 Total $480.00' });
    const ci = { division: 'turf', po: ord.po_number, deliveries: { add: [{ date: '12/02/2026', qty: 12, unit_cost: 40, invoice_num: '5500' }] },
      sources: { 'deliveries.add.0.qty': String(d.id) }, document: { attached: 1 } };
    const p = await propose('demo.l2', 'propose_purchase_order_change', ci, { message: `add this invoice to ${ord.po_number}`, attachments: [att(d)] });
    const enter = p.card && p.card.needs && (p.card.needs.choices || []).find(c => /^Enter it as a delivery/.test(c.value || ''));
    ok('(setup) two buttons', Boolean(enter), p.error || (p.card && p.card.needs));
    if (!enter) return;
    const p2 = await propose('demo.l2', 'propose_purchase_order_change', ci, { message: enter.value, thread: p.thread, attachments: [] });
    ok('the delivery card, its figures "read from invoice-4471.pdf (earlier message)" (break: named as if on this message)', p2.card && p2.card.kind === 'po.delivery.files'
      && rowsOfCard(own(p2)).some(r => /read from invoice-4471\.pdf \(earlier message\)/.test(r.source || '')), p2.error || (p2.card && [p2.card.kind, rowsOfCard(own(p2))]));
  },

  async invoiceTotal() {
    section('No total given: the question quotes the printed Total, never the invoice number');
    await quietHour();
    const d = await pdfDoc('demo.l3', { inv: '4471', text: 'ACME STONE CO.\nInvoice 4471\nDate 12/01/2026\nCrushed stone 12 tons @ 40.00\nFuel surcharge 14.40\nTotal $494.40' });
    const inp = createInput(d, { invoice_total: undefined });
    delete inp.sources.invoice_total;
    const p = await propose('demo.l3', 'propose_purchase_order', inp, { message: ASK, attachments: [att(d)] });
    ok('"These lines come to $480.00; the invoice says $494.40." (break: "$4,471.00")', p.card && p.card.needs && p.card.needs.question === 'These lines come to $480.00; the invoice says $494.40.',
      p.error || (p.card && p.card.needs));
  },

  async plainWarning() {
    section('A plain order card for an invoice already booked shows where');
    await quietHour();
    const d = await pdfDoc('demo.l2');
    await bookOn(d.inv);
    const inp = createInput(d); delete inp.document; delete inp.invoice_total; delete inp.sources.invoice_total;
    const p = await propose('demo.l2', 'propose_purchase_order', inp, { message: ASK, attachments: [att(d)] });
    ok('the warning names the order (no box: the plain card is as before)', p.card && p.card.kind === 'po.create' && !p.card.again
      && (p.card.warnings || []).some(w => new RegExp(`^Invoice ${d.inv} from Acme Stone Co\\. is already on SUP-\\d+`).test(w)), p.error || (p.card && p.card.warnings));
  },

  async editAlone() {
    section('A change to an order\'s header with a file: the file on its own card');
    await quietHour();
    const ord = anOrder({ project_id: 'j1001', cost_code: '200', title: 'Stone' });
    await call(poHandler, 'POST', '/api/purchase-orders?division=turf', { purchaseOrder: ord });
    const d = await pdfDoc('demo.l2');
    const p = await propose('demo.l2', 'propose_purchase_order_change', { division: 'turf', po: ord.po_number, set: { notes: 'Call before delivery' }, document: { attached: 1 } },
      { message: `enter this on ${ord.po_number}: set the notes to Call before delivery`, attachments: [att(d)] });
    ok('the edit card says to attach the file on its own card', p.card && p.card.kind === 'po.edit' && (p.card.notes || []).includes('Attach the file on its own card: say which order it goes on.'),
      p.error || (p.card && [p.card.kind, p.card.notes, p.card.warnings, Object.keys(p.card)]));
  },

  async oldCancel() {
    section('An older tab\'s Cancel');
    await quietHour();
    const d = await pdfDoc('demo.l2');
    const p = await propose('demo.l2', 'propose_purchase_order', createInput(d), { message: ASK, attachments: [att(d)] });
    const k = await cancel('demo.l2', own(p), { caps: OLD });
    ok('a proposed card: cancelled (nothing was stored)', k.statusCode === 200 && (await actionRow(p.card.id)).status === 'cancelled', [k.statusCode, k.body.error]);
    const e = await pdfDoc('demo.l2');
    const pe = await propose('demo.l2', 'propose_purchase_order', createInput(e), { message: ASK, attachments: [att(e)] });
    handlerHook = failPoWrite(503, { error: 'busy' });
    await confirm('demo.l2', own(pe));
    handlerHook = null;
    const ke = await cancel('demo.l2', own(pe), { caps: OLD });
    ok('an interrupted one: the out-of-date sentence, left interrupted (it holds a stored copy)', ke.statusCode === 409
      && ke.body.error === 'This card makes the order and attaches its file. This Mathis tab is out of date: reload the page, then confirm it again.'
      && (await actionRow(pe.card.id)).status === 'interrupted', [ke.statusCode, ke.body.error]);
    const kn = await cancel('demo.l2', own(pe));
    ok('  a current tab cancels it', kn.statusCode === 200 && (await actionRow(pe.card.id)).status === 'cancelled', [kn.statusCode, kn.body.error]);
  },

  async earlierWhich() {
    section('T(A)-4 (the owner\'s call, 26 December): "make a PO for it" with two invoices sent earlier asks which');
    await quietHour();
    const e1 = await pdfDoc('demo.l2', { filename: 'invoice-first.pdf' });
    const e2 = await pdfDoc('demo.l2', { filename: 'invoice-second.pdf' });
    const th = await newThread('demo.l2');
    for (const d of [e1, e2]) {
      await q("INSERT INTO mathis_messages (thread_id, role, content, attachment_ids) VALUES ($1, 'user', 'here is an invoice', $2::jsonb)", [th, JSON.stringify([d.id])]);
    }
    const msg = 'make a PO for it on Turf Job 1001, code 200';
    const p1 = await propose('demo.l2', 'propose_purchase_order', createInput(e1, { document: { earlier: 'it' } }), { message: msg, thread: th });
    ok('"make a PO for it ..." with two invoices sent earlier: "Which of the files you sent earlier?", a button each, newest first, no card',
      p1.card && p1.card.status === 'needs' && p1.card.needs.question === 'Which of the files you sent earlier?'
        && JSON.stringify(p1.card.needs.choices.map(c => [c.label, c.value])) === JSON.stringify([['invoice-second.pdf', `file #${e2.id}`], ['invoice-first.pdf', `file #${e1.id}`]]),
      p1.error || p1.card);
    const p2 = await propose('demo.l2', 'propose_purchase_order', createInput(e1, { document: { earlier: `file #${e1.id}` } }), { message: `file #${e1.id}`, thread: th });
    ok('  the button for invoice-first.pdf: the order card with that file, its figures read from it (earlier message)', p2.card && p2.card.kind === 'po.create.files'
      && rowsOfCard(own(p2)).some(r => /read from invoice-first\.pdf \(earlier message\)/.test(r.source || '')) && !/invoice-second/.test(JSON.stringify(p2.card)),
    p2.error || (p2.card && rowsOfCard(own(p2))));
    // The button says only which file: the order the request gave stands when the model sends the document alone.
    const th2 = await newThread('demo.l2');
    for (const d of [e1, e2]) {
      await q("INSERT INTO mathis_messages (thread_id, role, content, attachment_ids) VALUES ($1, 'user', 'here is an invoice', $2::jsonb)", [th2, JSON.stringify([d.id])]);
    }
    const p3 = await propose('demo.l2', 'propose_purchase_order', createInput(e1, { document: { earlier: 'it' } }), { message: msg, thread: th2 });
    ok('  asked again in another conversation: the question', p3.card && p3.card.status === 'needs', p3.error || p3.card);
    const p4 = await propose('demo.l2', 'propose_purchase_order', { document: { earlier: `file #${e1.id}` } }, { message: `file #${e1.id}`, thread: th2 });
    ok('  the button, the model sending only the document: the order card for Turf Job 1001, code 200, with invoice-first.pdf', p4.card && p4.card.kind === 'po.create.files'
      && /1001/.test(JSON.stringify(rowsOfCard(own(p4)))) && rowsOfCard(own(p4)).some(r => /read from invoice-first\.pdf \(earlier message\)/.test(r.source || ''))
      && !/invoice-second/.test(JSON.stringify(p4.card)), p4.error || (p4.card && rowsOfCard(own(p4))));
  },
};

(async () => {
  try {
    await setUp();
    // ONLY=<names>: those later sections alone ('main' for the first part).
    const only0 = (process.env.ONLY || '').split(',').filter(Boolean);
    if (!only0.length || only0.includes('main')) await suite();
  } catch (err) {
    failed++;
    console.error(err);
  }
  try {
    const only = (process.env.ONLY || '').split(',').filter(Boolean);
    for (const [name, fn] of Object.entries(LATER)) {
      if (only.length && !only.includes(name)) continue;
      handlerHook = null;
      try { await fn(); } catch (err) { failed++; console.log(`  \u2717 ${name} threw: ${err && err.stack || err}`); }
    }
  } finally {
    try { await cleanUp(); } catch (e) { console.error('cleanup failed', e.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
