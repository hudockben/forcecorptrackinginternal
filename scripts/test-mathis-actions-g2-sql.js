#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards for a job's Documents, the Home tab's deadlines and the
 * company's hours a work day (PR 3, G2), against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-g2-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, api/documents.js,
 * api/deadlines.js, api/equipment-utilization.js and api/purchase-orders.js,
 * with the neon driver swapped for this pool. The stand-in model never reaches
 * the network; the key below is a placeholder the stub ignores.
 *
 * Covers, for each kind (the standard matrix, T1 to T7): who may at every
 * level (sales, level 1, level 2 on their own upload and on another's, level
 * 3, admin, platform, no access, another division's admin, a company admin
 * without the Executive division, a grant taken away before the confirm);
 * what the card shows, the same at every level allowed; the card equal to
 * what lands, read back through the page's own GET; stale cards; a double
 * confirm writing once; Undo by the owner's rules (24 hours, only while
 * unchanged, only for a level holding the inverse); the typed name on
 * deletes (a file's whole name, a deadline's words as the card shows them,
 * each as a keyboard types it); already gone; the audit rows; and the chat
 * turn offering these tools only to change requests. Then what review found
 * (G2 fixes): an order or a job gone before the confirm or the Undo, a folder
 * on a job whose tab was never opened, a Confirm again claiming another's
 * deadline, two files or deadlines that read alike, a job named for a
 * deadline delete, a file named nowhere, the folder a General file goes in,
 * and the Schedule line of a deadline card.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-actions-g2-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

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
  for (let i = 0; i < (turn.tools || []).length; i++) {
    const t = turn.tools[i];
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `tu_${i}_${index}`, name: t.name } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input || {}) } };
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
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const intentMod   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const registryMod = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const M        = require(path.join(ROOT, 'api/lib/equipment-metrics.js'));
const poHandler   = require(path.join(ROOT, 'api/purchase-orders.js'));
const docHandler  = require(path.join(ROOT, 'api/documents.js'));
const dlHandler   = require(path.join(ROOT, 'api/deadlines.js'));
const eqHandler   = require(path.join(ROOT, 'api/equipment-utilization.js'));
const actHandler  = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler  = require(path.join(ROOT, 'api/ai/mathis.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const flat = c => JSON.stringify(c);

const CO = 'MATHGTWOTEST';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-17';
const NF1 = 'Northfield Park – Field 1';
const RV = 'Riverside Complex';
const HC = 'Hillcrest Lot';
const PY = 'Pinetree Yard';

async function cleanUp() {
  await q('DELETE FROM document_links WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM document_audit_log WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_documents WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM deadlines WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

// A login's role is its Turf role where it has one (auth.js accountOverlay):
// alex.r is a company admin; pave.a, a Paving admin whose Turf role is level
// 3, is not; turf.a is a company admin who does not open Executive.
const PEOPLE = {
  'alex.r':   { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', executive: 'admin' } },
  'sam.t':    { roles: { turf: 'level3', paving: 'level3', kiewit: 'level3' } },
  'jordan.m': { roles: { turf: 'level2', paving: 'level2', kiewit: 'level2' } },
  'casey.b':  { roles: { turf: 'level2' } },
  'lee.k':    { roles: { turf: 'level1', paving: 'level1' } },
  'pat.s':    { roles: { turf: 'sales', paving: 'sales' } },
  'kim.k':    { roles: { kiewit: 'level3' } },
  'pave.a':   { roles: { paving: 'admin', turf: 'level3' } },
  'turf.a':   { roles: { turf: 'admin', paving: 'level3' } },
  'plat.a':   { roles: null, platform: true },
};

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Field Kinds Co', '{turf,paving,kiewit,mansio,executive}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, CO, p.platform ? 'admin' : 'level1', p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role: 'level1',
      divisionRoles: p.roles || undefined, isPlatformAdmin: Boolean(p.platform) }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1', 'rv']);
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': NF1, 'job-number': '24-101', bidItems: [] });
  await blob('fct_project_rv', { id: 'rv', 'project-name': RV, 'job-number': '24-118', bidItems: [] });
  await blob('fct_paving_projects_index', ['hc']);
  await blob('fct_paving_project_hc', { id: 'hc', 'project-name': HC, 'job-number': '25-201', bidItems: [] });
  await blob('fct_kiewit_projects_index', ['py']);
  await blob('fct_kiewit_project_py', { id: 'py', 'project-name': PY, 'job-number': '26-301', 'end-date': '2027-06-30', bidItems: [] });
  await blob('fct_lists', { suppliers: [{ name: 'Northwind Rebar' }], employees: [] });
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, as, extra) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: Object.assign({ authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99' }, extra || {}) };
  await h(req, res);
  return res;
}
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
const docsApi = (method, url, body, as) => call(docHandler, method, url, body, as);
const dlApi = (method, url, body, as) => call(dlHandler, method, url, body, as);
const eqApi = (method, url, body, as) => call(eqHandler, method, url, body, as);
const poPage = (method, url, body, as) => call(poHandler, method, url, body, as);
const pool_sql = makeSql(pool);

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g2-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread });
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: [], openNeeds,
  }, tool, input);
  return Object.assign(out, { thread });
}
const confirm = (user, card, extra) => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread }, extra || {}), user);
const undo = (user, card) => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread }, user);
const cancel = (user, card) => card ? act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread }, user) : null;
async function logOf(id) { return q('SELECT event, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
const blockRow = (card, key) => (card.blocks || []).flatMap(b => b.rows || []).find(r => r.key === key) || null;
const rowKeys = card => (card.blocks || []).flatMap(b => b.rows || []).map(r => r.key);
const sectionKeys = card => (card.sections || []).map(s => s.key);
const sectionText = (card, key) => flat(((card.sections || []).find(s => s.key === key) || {}).items || []);
const shown = card => flat({ blocks: card.blocks, sections: card.sections, notes: card.notes, confirm: card.confirm, title: card.title, summary: card.summary });
const MONEY = /\$|unit_cost|budget|cost recovery rate|rate/i;

// ── Documents' reading helpers ──────────────────────────────────────────────

async function docRow(id) { return (await q('SELECT * FROM project_documents WHERE id = $1', [id]))[0] || null; }
async function linksOf(id, type) {
  return (await q('SELECT target_id FROM document_links WHERE document_id = $1 AND link_type = $2 ORDER BY target_id', [id, type])).map(r => r.target_id);
}
async function listingOf(projectId, as) {
  const r = await docsApi('GET', `/api/documents?division=turf${projectId ? '&projectId=' + projectId : ''}`, null, as || 'alex.r');
  return r.body || {};
}
async function folderNamed(projectId, name, parentId) {
  const l = await listingOf(projectId);
  return (l.folders || []).find(f => f.name === name && (parentId === undefined || String(f.parent_id || '') === String(parentId || ''))) || null;
}
async function auditOf(cardId) {
  return q("SELECT action, document_id, folder_id, actor, detail FROM document_audit_log WHERE company_code = $1 AND detail->>'action_id' = $2 ORDER BY id", [CO, cardId]);
}
const FOLDER = {};
async function addDoc(id, filename, o) {
  await q(`INSERT INTO project_documents (id, company_code, division, project_id, filename, content_type, size_bytes, storage_key, uploaded_by, uploaded_at)
           VALUES ($1, $2, 'turf', $3, $4, $5, $6, $7, $8, NOW() - make_interval(hours => $9::int))`,
  [id, CO, o.project || null, filename, o.type || 'application/pdf', o.size || 245760, `${CO}/${id}`, o.by, o.hoursAgo || 0]);
  for (const [type, target] of [['folder', o.folder]].concat(o.links || [])) {
    await q('INSERT INTO document_links (document_id, company_code, link_type, target_id, created_by) VALUES ($1, $2, $3, $4, $5)', [id, CO, type, target, o.by]);
  }
}

async function seed() {
  // Two Turf orders: PO-0042 on Northfield, PO-0050 on no job.
  const o42 = { id: 'o42', po_number: 'PO-0042', title: 'Rebar', supplier: 'Northwind Rebar', status: 'pending', date_created: '2026-12-01',
    project_id: 'nf1', cost_code: '02-200', sub_code: '10', notes: '', lines: [{ id: 'ln1', description: 'Rebar #4', quantity: 10, unit: 'EA', unit_cost: 12 }] };
  const r42 = await poPage('POST', '/api/purchase-orders?division=turf', { purchaseOrder: o42 });
  const r50 = await poPage('POST', '/api/purchase-orders?division=turf', { purchaseOrder: Object.assign({}, o42, { id: 'o50', po_number: 'PO-0050', title: 'Shop stock', project_id: '', lines: [] }) });
  ok('(setup) PO-0042 and PO-0050 on the Turf list', r42.statusCode === 200 && r50.statusCode === 200, [r42.body, r50.body]);
  // The Documents tab opened once on Northfield and on the General area (the page's PUT seeds the tree).
  const t1 = await docsApi('PUT', '/api/documents?division=turf&projectId=nf1', { costCodes: [] });
  const t2 = await docsApi('PUT', '/api/documents?division=turf', { costCodes: [] });
  ok('(setup) the folder trees seeded', t1.statusCode === 200 && t2.statusCode === 200, [t1.statusCode, t1.body, t2.statusCode, t2.body]);
  for (const name of ['Submittals', 'Photos', 'Permits & Insurance', 'Contract', 'Closeout']) FOLDER[name] = (await folderNamed('nf1', name, null) || {}).id;
  FOLDER.Office = (await folderNamed(null, 'Office', null) || {}).id;
  ok('(setup) the standard folders found', Object.values(FOLDER).every(Boolean), FOLDER);
  await addDoc('d-geo', 'Geotech Report.pdf', { project: 'nf1', by: 'jordan.m', folder: FOLDER.Submittals });
  await addDoc('d-survey', 'Survey Photo.jpg', { project: 'nf1', by: 'casey.b', folder: FOLDER.Photos, type: 'image/jpeg', size: 1887436 });
  await addDoc('d-old', 'Old Permit.pdf', { project: 'nf1', by: 'jordan.m', folder: FOLDER['Permits & Insurance'], hoursAgo: 25 });
  await addDoc('d-spec', 'Turf Spec Sheet.pdf', { project: 'nf1', by: 'sam.t', folder: FOLDER.Submittals, links: [['po', 'o42'], ['po_line', 'o42:ln1']] });
  await addDoc('d-plan', 'Site Plan.pdf', { project: 'nf1', by: 'alex.r', folder: FOLDER.Contract });
  await addDoc('d-gen', 'Shop Safety Plan.pdf', { project: null, by: 'alex.r', folder: FOLDER.Office });
  const l = await listingOf('nf1', 'jordan.m');
  ok('(setup) Northfield\'s Documents list five files, and level 2 may trash only its own fresh upload', (l.documents || []).length === 5
    && l.documents.find(d => d.id === 'd-geo').canTrash === true && l.documents.find(d => d.id === 'd-old').canTrash === false
    && l.documents.find(d => d.id === 'd-survey').canTrash === false, (l.documents || []).map(d => [d.id, d.canTrash]));
}

// ── Documents: link to an order, take it off ────────────────────────────────

async function docEdit() {
  section('Documents: link a file to an order (who may)');
  const msg = `link the Geotech Report file on ${NF1} to PO-0042`;
  const input = { job: NF1, file: 'Geotech Report', link_po: 'PO-0042' };
  for (const [user, inp, m, who, why] of [
    ['lee.k', input, msg, 'level 1', /level 2 or above/],
    ['pat.s', input, msg, 'sales', /sales login/],
    ['kim.k', Object.assign({ division: 'turf' }, input), msg + ' in Turf', 'a login without Turf', /do not have access to Turf/],
  ]) {
    const r = await propose(user, 'propose_document_po_link', inp, { message: m });
    ok(`${who}: no card`, !r.card && why.test(r.error || ''), r.error || (r.card && r.card.status));
  }
  const other = await propose('jordan.m', 'propose_document_po_link', { job: NF1, file: 'Survey Photo', link_po: 'PO-0042' },
    { message: `link the Survey Photo file on ${NF1} to PO-0042` });
  ok('level 2 on another\'s upload: refused with the handler\'s words', !other.card && /only change your own uploads/.test(other.error || ''), other.error || other.card);
  const s3 = await propose('sam.t', 'propose_document_po_link', { job: NF1, file: 'Survey Photo', link_po: 'PO-0042' },
    { message: `link the Survey Photo file on ${NF1} to PO-0042` });
  ok('level 3 on anyone\'s upload: a card', s3.card && s3.card.status === 'proposed' && s3.card.kind === 'docs.edit', s3.error || s3.card);
  await cancel('sam.t', s3.card);
  const pl = await propose('plat.a', 'propose_document_po_link', input, { message: msg });
  ok('a platform admin: a card', pl.card && pl.card.status === 'proposed', pl.error || pl.card);
  await cancel('plat.a', pl.card);

  section('Documents: the link card, confirmed');
  const own = await propose('jordan.m', 'propose_document_po_link', input, { message: msg });
  const adm = await propose('alex.r', 'propose_document_po_link', input, { message: msg });
  ok('level 2 (its own upload) and an admin get a card', own.card && adm.card, [own.error, adm.error]);
  if (!own.card || !adm.card) return;
  ok('  level 2 sees exactly what an admin sees', shown(own.card) === shown(adm.card), [shown(own.card), shown(adm.card)]);
  await cancel('alex.r', adm.card);
  ok('  the file, its job, its folder, who uploaded it, its size and the orders before and after; no money',
    blockRow(own.card, 'file').after === 'Geotech Report.pdf' && blockRow(own.card, 'job').after === `${NF1} (24-101)`
    && /Documents › Northfield Park – Field 1 \(24-101\) › Submittals/.test(blockRow(own.card, 'folders').after)
    && /^jordan\.m · /.test(blockRow(own.card, 'uploaded').after) && blockRow(own.card, 'size').after === '240 KB'
    && blockRow(own.card, 'orders').before === 'None' && blockRow(own.card, 'orders').after === 'PO-0042' && !MONEY.test(shown(own.card)), own.card.blocks);
  ok('  only the rows and sections the Documents tab shows', rowKeys(own.card).every(k => ['file', 'job', 'folders', 'note', 'orders', 'uploaded', 'size'].includes(k))
    && sectionKeys(own.card).every(k => ['stays', 'afterwards'].includes(k)) && /order's own folder under Purchase Orders/.test(sectionText(own.card, 'stays')), [rowKeys(own.card), own.card.sections]);
  const [c1, c2] = await Promise.all([confirm('jordan.m', own.card), confirm('jordan.m', own.card)]);
  ok('two confirms at once both end done', c1.statusCode === 200 && c2.statusCode === 200 && c1.body.card.status === 'done' && c2.body.card.status === 'done',
    [c1.statusCode, c1.body, c2.statusCode, c2.body]);
  ok('  linked once', flat(await linksOf('d-geo', 'po')) === '["o42"]', await linksOf('d-geo', 'po'));
  const poFolder = (await q("SELECT id FROM project_folders WHERE company_code = $1 AND slug = 'po-o42'", [CO]))[0];
  const listed = ((await listingOf('nf1')).documents || []).find(d => d.id === 'd-geo');
  ok('  as the card showed it, read back through the page\'s GET: on PO-0042, in its folder too, name and note as they were',
    listed && flat(listed.po_ids) === '["o42"]' && poFolder && listed.folder_ids.includes(poFolder.id) && listed.folder_ids.includes(FOLDER.Submittals)
    && listed.filename === 'Geotech Report.pdf' && !listed.note, listed);
  const done = c1.body.card;
  ok('  the result says so, offers Undo, and names what it touched', /Linked Geotech Report\.pdf to PO-0042 in Turf Management Documents/.test(done.result.message)
    && done.result.undo.offered && done.result.touched && done.result.touched.kind === 'doc' && flat(done.result.touched.projectIds) === '["nf1"]'
    && flat(done.result.touched.documentIds) === '["d-geo"]' && done.result.touched.poIds.includes('o42'), done.result);
  const ex = (await logOf(own.card.id)).find(e => e.event === 'executed');
  ok('the log names the handler, the call and the confirmer', ex && ex.detail.handler === 'documents' && ex.detail.method === 'PATCH' && ex.detail.confirmer === 'jordan.m',
    ex && ex.detail);
  const au = await auditOf(own.card.id);
  ok('  and the Documents audit log holds the link, marked as Mathis\'s', au.some(a => a.action === 'LINK' && a.document_id === 'd-geo' && a.detail.via === 'mathis'
    && a.actor === 'jordan.m'), au);

  section('Documents: Undo of a link, by the owner rules');
  await q("UPDATE project_documents SET uploaded_by = 'casey.b' WHERE id = 'd-geo'");
  const notOwn = await undo('jordan.m', own.card);
  ok('level 2: no Undo once the file is no longer its own upload', notOwn.statusCode === 403 && /only change your own uploads/.test(notOwn.body.error || ''), notOwn.body);
  await q("UPDATE project_documents SET uploaded_by = 'jordan.m' WHERE id = 'd-geo'");
  const u = await undo('jordan.m', own.card);
  ok('its own again: Undo opens a card taking it off PO-0042', u.statusCode === 200 && u.body.card.kind === 'docs.edit'
    && blockRow(u.body.card, 'orders').before === 'PO-0042' && blockRow(u.body.card, 'orders').after === 'None', u.body);
  const uc = u.body.card ? await confirm('jordan.m', u.body.card) : null;
  ok('  and its confirm does (the file stays in the order\'s folder, as the tab\'s Remove leaves it)', uc && uc.body.card.status === 'done'
    && !(await linksOf('d-geo', 'po')).length && (await linksOf('d-geo', 'folder')).includes(poFolder.id), uc && uc.body);

  section('Documents: a stale link card, a change since, the 24 hours, a level taken away');
  const st = await propose('sam.t', 'propose_document_po_link', { job: NF1, file: 'Survey Photo', link_po: 'PO-0042' },
    { message: `link the Survey Photo file on ${NF1} to PO-0042` });
  const note = await docsApi('PATCH', '/api/documents?division=turf&id=d-survey', { note: 'Field copy' }, 'alex.r');
  ok('(setup) a colleague writes a note on the file on the page', note.statusCode === 200, note.body);
  const sr = st.card ? await confirm('sam.t', st.card) : null;
  ok('the confirm is refused as changed: stale, nothing linked', sr && sr.statusCode === 409 && sr.body.card.status === 'stale' && !(await linksOf('d-survey', 'po')).length,
    sr && sr.body);
  ok('  the card made again shows the note now on the file', sr && sr.body.next && blockRow(sr.body.next, 'note') && blockRow(sr.body.next, 'note').after === 'Field copy',
    sr && sr.body.next);
  const s2 = sr && sr.body.next ? await confirm('sam.t', sr.body.next) : null;
  ok('  and confirms', s2 && s2.body.card.status === 'done' && flat(await linksOf('d-survey', 'po')) === '["o42"]', s2 && s2.body);
  await docsApi('PATCH', '/api/documents?division=turf&id=d-survey', { note: 'Field copy, signed' }, 'alex.r');
  const late = s2 ? await undo('sam.t', sr.body.next) : null;
  ok('Undo is refused once the file changed since', late && late.statusCode === 409 && /changed since, so Undo is no longer offered/.test(late.body.error || ''), late && late.body);

  const ln = await propose('jordan.m', 'propose_document_po_link', { job: NF1, file: 'Geotech Report', link_po: 'PO-0050' },
    { message: `link the Geotech Report file on ${NF1} to PO-0050` });
  ok('(setup) an order on no job is offered too, as the page\'s picker does', ln.card && blockRow(ln.card, 'orders').after === 'PO-0050', ln.error || ln.card);
  await setRoles('jordan.m', { turf: 'level1', paving: 'level2', kiewit: 'level2' });
  const dem = ln.card ? await confirm('jordan.m', ln.card) : null;
  ok('a login moved to Turf level 1 before the confirm is refused, nothing linked', dem && dem.statusCode === 403 && dem.body.card.status === 'refused'
    && !(await linksOf('d-geo', 'po')).length, dem && dem.body);
  await setRoles('jordan.m', PEOPLE['jordan.m'].roles);
  const ln2 = await propose('jordan.m', 'propose_document_po_link', { job: NF1, file: 'Geotech Report', link_po: 'PO-0050' },
    { message: `link the Geotech Report file on ${NF1} to PO-0050` });
  const lc = ln2.card ? await confirm('jordan.m', ln2.card) : null;
  ok('(setup) linked to PO-0050', lc && lc.body.card.status === 'done', lc && lc.body);
  await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [ln2.card.id]);
  const old = await undo('jordan.m', ln2.card);
  ok('Undo after 24 hours is refused', old.statusCode === 409 && /24 hours, and that time is up/.test(old.body.error || ''), old.body);

  section('Documents: taking a file off an order it is on a delivery of');
  const off = await propose('alex.r', 'propose_document_po_link', { job: NF1, file: 'Turf Spec Sheet', unlink_po: 'PO-0042' },
    { message: `take the Turf Spec Sheet file on ${NF1} off PO-0042` });
  ok('the card says it comes off the delivery too, and that there is no Undo', off.card && blockRow(off.card, 'orders').before === 'PO-0042'
    && blockRow(off.card, 'orders').after === 'None' && /one of the order's deliveries/.test(sectionText(off.card, 'stays'))
    && /No Undo/.test(sectionText(off.card, 'afterwards')), off.error || off.card);
  const oc = off.card ? await confirm('alex.r', off.card) : null;
  ok('  confirmed: off the order and its delivery, still in its folders, and no Undo offered', oc && oc.body.card.status === 'done'
    && !(await linksOf('d-spec', 'po')).length && !(await linksOf('d-spec', 'po_line')).length && (await linksOf('d-spec', 'folder')).includes(FOLDER.Submittals)
    && !oc.body.card.result.undo.offered, oc && oc.body);
  const ask = await propose('alex.r', 'propose_document_po_link', { job: NF1, file: 'Geotech Report' }, { message: `rename the Geotech Report file on ${NF1}` });
  ok('a change the tab does not offer (a rename): no card, and it says what can be changed', !ask.card && /link the file to, or take it off/.test(ask.error || ''), ask.error || ask.card);
}

// ── Documents: detach from a Procurement row or a delivery (F1) ────────────

async function docDetach() {
  section('Documents: detach a file from a Procurement row (who may, as the paperclip\'s mayDetach)');
  await q(`INSERT INTO procurement_items (id, company_code, division, project_id, description, quantity, unit, vendor, cost_code, sub_code, source)
           VALUES ('pi-nets', $1, 'turf', 'nf1', 'Backstop Nets', 4, 'EA', 'Northwind Rebar', '02-200', '10', 'manual'),
                  ('pi-sand', $1, 'turf', 'nf1', 'Infill Sand', 40, 'TON', 'Valley Sand Co', '02-200', '20', 'manual')`, [CO]);
  await addDoc('d-quote', 'Nets Quote.pdf', { project: 'nf1', by: 'jordan.m', folder: FOLDER.Submittals, links: [['procurement', 'pi-nets'], ['procurement', 'pi-sand']] });
  const o60 = { id: 'o60', po_number: 'PO-0060', title: 'Infill', supplier: 'Valley Sand Co', status: 'pending', date_created: '2026-12-02',
    project_id: 'nf1', cost_code: '02-200', sub_code: '20', notes: '', lines: [
      { id: 'dl1', date: '2026-12-14', qty: 12, unit: 'TON', unit_cost: 31, invoice_num: 'T-4471' },
      { id: 'dl2', date: '2026-12-15', qty: 8, unit: 'TON', unit_cost: 31, invoice_num: 'T-4480' }] };
  const r60 = await poPage('POST', '/api/purchase-orders?division=turf', { purchaseOrder: o60 });
  ok('(setup) PO-0060 with two deliveries', r60.statusCode === 200, r60.body);
  await addDoc('d-ticket', 'Delivery Ticket 4471.pdf', { project: 'nf1', by: 'sam.t', folder: FOLDER.Submittals, links: [['po', 'o60'], ['po_line', 'o60:dl1'], ['po_line', 'o60:dl2']] });
  const msg = `detach the Nets Quote file on ${NF1} from the Backstop Nets row`;
  const input = { job: NF1, file: 'Nets Quote', detach_row: 'Backstop Nets' };
  for (const [user, who, want] of [
    ['lee.k', 'level 1', /level 2 or above/],
    ['pat.s', 'sales', /sales login/],
    ['casey.b', 'level 2, another\'s upload', /your own uploads/],
    ['jordan.m', 'level 2, its own upload', true],
    ['plat.a', 'a platform admin', true],
  ]) {
    const r = await propose(user, 'propose_document_po_link', input, { message: msg });
    if (want === true) ok(`${who}: a card`, r.card && r.card.status === 'proposed', r.error || r.card);
    else ok(`${who}: no card`, !(r.card && r.card.status === 'proposed') && want.test(r.error || (r.card && r.card.status) || ''), r.error || r.card);
    if (r.card) await cancel(user, r.card);
  }

  section('Documents: the row\'s Detach, red and typed as the page asks first; Undo attaches it again');
  const p = await propose('jordan.m', 'propose_document_po_link', input, { message: msg });
  ok('the card: red, the file\'s name to type, set apart', p.card && p.card.danger === true && p.card.confirm.typed === 'Nets Quote.pdf'
    && p.card.confirm.prompt === 'Type \u201cNets Quote.pdf\u201d to detach it' && p.card.confirm.label === 'Detach', p.error || p.card);
  if (!p.card) return;
  // The row it comes off struck, the row it stays on plain (never the whole
  // list struck with the row that stays in it); no word of a cost-code
  // folder the file is not filed in.
  const procRows = card => (card.blocks || []).flatMap(bl => bl.rows || []).filter(r => r.key === 'procurement')
    .map(r => [r.label, r.before === undefined ? null : r.before, r.after]);
  ok('  the row taken off struck, the row it stays on plain, the file kept, Undo said',
    flat(procRows(p.card)) === flat([['Procurement row', 'Backstop Nets', 'Taken off'], ['Still attached to', null, 'Infill Sand']])
    && /is not deleted: it stays in the Vault/.test(sectionText(p.card, 'stays'))
    && /^\["Undo \(for 24 hours while no one changes the file or the row\) attaches it to the row again"\]$/.test(sectionText(p.card, 'afterwards')), procRows(p.card));
  ok('  filed in no cost-code folder: the card names none', !/cost|02-200/.test(sectionText(p.card, 'stays')), sectionText(p.card, 'stays'));
  const wrong = await confirm('jordan.m', p.card, { confirmText: 'Nets Quote' });
  ok('  another name typed: refused, still attached', wrong.statusCode === 400 && wrong.body.error === 'Type \u201cNets Quote.pdf\u201d to detach it.'
    && (await linksOf('d-quote', 'procurement')).includes('pi-nets'), wrong.body);
  const none = await confirm('jordan.m', p.card);
  ok('  nothing typed: refused', none.statusCode === 400 && (await linksOf('d-quote', 'procurement')).includes('pi-nets'), none.body);
  const c = await confirm('jordan.m', p.card, { confirmText: ' nets quote.PDF ' });
  ok('  typed: off the row, on the other row still, in its folder still', c.statusCode === 200 && c.body.card.status === 'done'
    && flat(await linksOf('d-quote', 'procurement')) === '["pi-sand"]' && (await linksOf('d-quote', 'folder')).includes(FOLDER.Submittals)
    && !(await docRow('d-quote')).deleted_at, c.body);
  const t = c.body.card.result.touched;
  ok('  touched: the Documents, and the Procurement sheet too', t && t.kind === 'doc' && flat(t.documentIds) === '["d-quote"]'
    && flat(t.also) === '[{"kind":"procurement","divisions":["turf"],"ids":["pi-nets"]}]', t);
  ok('  Undo offered', c.body.card.result.undo.offered, c.body.card.result);
  const au = await auditOf(p.card.id);
  ok('  the document audit log has the unlink, tagged with the card', au.some(a => /UNLINK/i.test(a.action) && a.document_id === 'd-quote'), au);
  const u = await undo('jordan.m', p.card);
  ok('Undo: a card that attaches it to the row again (not red), the row it goes on and the row it is on', u.body.card && u.body.card.kind === 'docs.edit' && !u.body.card.danger
    && flat(procRows(u.body.card)) === flat([['Procurement row', '', 'Backstop Nets'], ['Still attached to', null, 'Infill Sand']]), u.body.card ? procRows(u.body.card) : u.body);
  ok('  it says the file goes in the row\'s cost-code folder, as attaching from the row files it', u.body.card
    && /goes in the row's 02-200 folder too \(made if it is missing\)/.test(sectionText(u.body.card, 'stays')), u.body.card && sectionText(u.body.card, 'stays'));
  const uc = u.body.card ? await confirm('jordan.m', u.body.card) : null;
  ok('  confirmed: on both rows again', uc && uc.body.card.status === 'done' && flat(await linksOf('d-quote', 'procurement')) === '["pi-nets","pi-sand"]', uc && uc.body);
  const deleted = await propose('jordan.m', 'propose_document_po_link', { job: NF1, file: 'Nets Quote', detach_row: 'Backstop Nets' }, { message: msg });
  ok('a detach of a file filed in the row\'s cost-code folder says it stays there', deleted.card
    && /in every folder it is filed in \(the row's 02-200 folder too\), as the row's Detach leaves it/.test(sectionText(deleted.card, 'stays')), deleted.error || (deleted.card && sectionText(deleted.card, 'stays')));
  await q("UPDATE procurement_items SET deleted_at = NOW() WHERE id = 'pi-nets'");
  const dc = deleted.card ? await confirm('jordan.m', deleted.card, { confirmText: 'Nets Quote.pdf' }) : null;
  ok('a detach confirmed after the row was deleted on the sheet: still detached (the link goes; the file stays)', dc && dc.body.card && ['done', 'stale'].includes(dc.body.card.status), dc && dc.body);
  await q("UPDATE procurement_items SET deleted_at = NULL WHERE id = 'pi-nets'");
  const paving = await propose('jordan.m', 'propose_document_po_link', { division: 'paving', file: 'Nets Quote', detach_row: 'Backstop Nets' },
    { message: 'detach the paving Nets Quote file from the Backstop Nets row' });
  ok('a Procurement row outside Turf: no card', !paving.card && /No Procurement sheet is kept for this job/.test(paving.error || '') && !/Turf/.test(paving.error || ''), paving.error || paving.card);

  section('Documents: a delivery\'s Detach, red and typed; no Undo (a file reaches a delivery only from its paperclip)');
  const dmsg = `detach the Delivery Ticket 4471 file on ${NF1} from the 12/14 delivery of PO-0060`;
  const lv2 = await propose('jordan.m', 'propose_document_po_link', { job: NF1, file: 'Delivery Ticket 4471', detach_delivery: '12/14', delivery_po: 'PO-0060' }, { message: dmsg });
  ok('level 2, another\'s upload: no card', !(lv2.card && lv2.card.status === 'proposed') && /your own uploads/.test(lv2.error || ''), lv2.error || lv2.card);
  const d = await propose('alex.r', 'propose_document_po_link', { job: NF1, file: 'Delivery Ticket 4471', detach_delivery: '12/14', delivery_po: 'PO-0060' }, { message: dmsg });
  ok('the card: red, the name to type, the delivery, and no Undo said', d.card && d.card.danger === true && d.card.confirm.typed === 'Delivery Ticket 4471.pdf'
    && /PO-0060 \u00b7 12\/14 \u00b7 12 TON \u00b7 ticket T-4471/.test(blockRow(d.card, 'delivery').before) && blockRow(d.card, 'delivery').after === 'Taken off'
    && /stays on PO PO-0060, and in every folder/.test(sectionText(d.card, 'stays'))
    && /^\["No Undo: a file goes onto a delivery only by being attached from the delivery's paperclip/.test(sectionText(d.card, 'afterwards'))
    && !/31|\$/.test(flat(d.card.blocks)), d.error || d.card);
  if (!d.card) return;
  const dco = await confirm('alex.r', d.card, { confirmText: 'Delivery Ticket 4471.pdf' });
  ok('  typed: off that delivery only; on the order and its other delivery still', dco.body.card && dco.body.card.status === 'done'
    && flat(await linksOf('d-ticket', 'po_line')) === '["o60:dl2"]' && flat(await linksOf('d-ticket', 'po')) === '["o60"]', dco.body);
  ok('  no Undo, and the card says why', !dco.body.card.result.undo.offered && /^No Undo: a file goes onto a delivery only/.test(dco.body.card.result.undo.note || ''), dco.body.card.result);
  ok('  touched: the Documents, with the delivery', dco.body.card.result.touched.kind === 'doc' && dco.body.card.result.touched.poLineIds.includes('o60:dl1'), dco.body.card.result.touched);
  const which = await propose('alex.r', 'propose_document_po_link', { job: NF1, file: 'Delivery Ticket 4471', detach_delivery: 'the delivery' },
    { message: `detach the Delivery Ticket 4471 file on ${NF1} from the delivery` });
  ok('a delivery not named: no card, or a question listing its deliveries', !(which.card && which.card.status === 'proposed') || (which.card && which.card.status === 'needs'), which.error || which.card);
  if (which.card) await cancel('alex.r', which.card);
}

// ── Documents: delete (to the trash), restore ───────────────────────────────

async function docDelete() {
  section('Documents: delete a file (who may)');
  const geo = { job: NF1, file: 'Geotech Report' };
  const lv1 = await propose('lee.k', 'propose_document_delete', geo, { message: `delete the Geotech Report file on ${NF1}` });
  ok('level 1: no card', !lv1.card && lv1.error, lv1.error);
  const sales = await propose('pat.s', 'propose_document_delete', geo, { message: `delete the Geotech Report file on ${NF1}` });
  ok('sales: no card', !sales.card && /sales login/.test(sales.error || ''), sales.error);
  const tooOld = await propose('jordan.m', 'propose_document_delete', { job: NF1, file: 'Old Permit' }, { message: `delete the Old Permit file on ${NF1}` });
  ok('level 2, its own upload of 25 hours ago: refused with the handler\'s words', !tooOld.card && /only within 24 hours of uploading it/.test(tooOld.error || ''), tooOld.error || tooOld.card);
  const others = await propose('jordan.m', 'propose_document_delete', { job: NF1, file: 'Survey Photo' }, { message: `delete the Survey Photo file on ${NF1}` });
  ok('level 2, another\'s upload: refused with the handler\'s words', !others.card && /only move your own uploads to the trash/.test(others.error || ''), others.error || others.card);
  const l3 = await propose('sam.t', 'propose_document_delete', { job: NF1, file: 'Survey Photo' }, { message: `delete the Survey Photo file on ${NF1}` });
  ok('level 3, another\'s upload: refused too (only an admin deletes any file)', !l3.card && /only move your own uploads/.test(l3.error || ''), l3.error || l3.card);

  section('Documents: level 2 deletes its own fresh upload');
  const d = await propose('jordan.m', 'propose_document_delete', geo, { message: `delete the Geotech Report file on ${NF1}` });
  ok('a red card, typed by the file\'s name', d.card && d.card.danger && d.card.kind === 'docs.delete' && d.card.confirm.typed === 'Geotech Report.pdf'
    && d.card.confirm.label === 'Delete', d.error || d.card);
  if (!d.card) return;
  ok('  the trash line, and no Undo at level 2', /Moves to the trash\. An admin can restore it for 30 days, then it is purged\./.test(sectionText(d.card, 'deleted'))
    && /No Undo at your level: an admin can restore it for 30 days/.test(sectionText(d.card, 'afterwards')), d.card.sections);
  ok('  the file\'s rows, no money', blockRow(d.card, 'file').after === 'Geotech Report.pdf' && !MONEY.test(shown(d.card))
    && rowKeys(d.card).every(k => ['file', 'job', 'folders', 'note', 'orders', 'uploaded', 'size'].includes(k)), d.card.blocks);
  const wrong = await confirm('jordan.m', d.card, { confirmText: 'Geotech' });
  ok('the wrong name typed: refused, nothing deleted', wrong.statusCode === 400 && !(await docRow('d-geo')).deleted_at, wrong.body);
  ok('  and it says the file goes to the trash', /move it to the trash/.test(wrong.body.error || ''), wrong.body);
  const none = await confirm('jordan.m', d.card, {});
  ok('nothing typed: refused', none.statusCode === 400 && !(await docRow('d-geo')).deleted_at, none.body);
  const stemOnly = await confirm('jordan.m', d.card, { confirmText: 'Geotech Report' });
  ok('the name without its extension: refused, as the console refuses it (the card asks for the whole name)', stemOnly.statusCode === 400
    && !(await docRow('d-geo')).deleted_at, stemOnly.body);
  const good = await confirm('jordan.m', d.card, { confirmText: '  geotech  report.PDF ' });
  const row = await docRow('d-geo');
  ok('the whole name, in any case and spacing: to the trash, as the page\'s own delete', good.statusCode === 200 && good.body.card.status === 'done'
    && row.deleted_at && row.deleted_by === 'jordan.m' && row.purge_after, good.body);
  ok('  gone from the page\'s list', !((await listingOf('nf1')).documents || []).some(x => x.id === 'd-geo'));
  ok('  the result: no Undo offered, an admin can restore it', /Moved Geotech Report\.pdf to the trash/.test(good.body.card.result.message)
    && !good.body.card.result.undo.offered && /admin can restore it for 30 days/.test(good.body.card.result.undo.note || ''), good.body.card.result);
  const au = await auditOf(d.card.id);
  ok('  the Documents audit log holds the delete, marked as Mathis\'s', au.some(a => a.action === 'DELETE' && a.document_id === 'd-geo' && a.detail.via === 'mathis'), au);
  const nu = await undo('jordan.m', d.card);
  ok('  an Undo asked anyway is refused', nu.statusCode === 403, nu.body);

  section('Documents: an admin deletes another\'s file, and Undo restores it');
  const a = await propose('alex.r', 'propose_document_delete', { job: NF1, file: 'Survey Photo.jpg' }, { message: `delete Survey Photo.jpg from ${NF1}` });
  ok('a card for an admin, Undo said', a.card && a.card.danger && /Undo \(admins, for 24 hours while it is still in the trash\) restores it/.test(sectionText(a.card, 'afterwards')),
    a.error || a.card);
  if (!a.card) return;
  const [g1, g2] = await Promise.all([confirm('alex.r', a.card, { confirmText: 'survey photo.JPG' }), confirm('alex.r', a.card, { confirmText: 'Survey Photo.jpg' })]);
  ok('two confirms at once: both done, one delete', g1.body.card.status === 'done' && g2.body.card.status === 'done' && (await docRow('d-survey')).deleted_at
    && (await auditOf(a.card.id)).filter(x => x.action === 'DELETE').length === 1, [g1.body, g2.body]);
  ok('  Undo offered', g1.body.card.result.undo.offered, g1.body.card.result);
  const u = await undo('alex.r', a.card);
  ok('Undo opens a (not red) restore card', u.statusCode === 200 && u.body.card.kind === 'docs.restore' && !u.body.card.danger
    && blockRow(u.body.card, 'file').after === 'Survey Photo.jpg', u.body);
  const ur = u.body.card ? await confirm('alex.r', u.body.card) : null;
  const back = await docRow('d-survey');
  ok('  its confirm restores it, its links as they were', ur && ur.body.card.status === 'done' && !back.deleted_at
    && flat(await linksOf('d-survey', 'po')) === '["o42"]' && (await linksOf('d-survey', 'folder')).includes(FOLDER.Photos)
    && ((await listingOf('nf1')).documents || []).some(x => x.id === 'd-survey'), ur && ur.body);

  section('Documents: a stale delete, one already in the trash, Undo after a restore on the page');
  const sd = await propose('alex.r', 'propose_document_delete', { job: NF1, file: 'Survey Photo' }, { message: `delete the Survey Photo file on ${NF1}` });
  await docsApi('PATCH', '/api/documents?division=turf&id=d-survey', { note: 'Keep: owner copy' }, 'sam.t');
  const sr = sd.card ? await confirm('alex.r', sd.card, { confirmText: 'Survey Photo.jpg' }) : null;
  ok('a file changed since its delete card: stale, not deleted', sr && sr.statusCode === 409 && sr.body.card.status === 'stale' && !(await docRow('d-survey')).deleted_at,
    sr && sr.body);
  if (sr && sr.body.next) await cancel('alex.r', sr.body.next);
  const gd = await propose('alex.r', 'propose_document_delete', { job: NF1, file: 'Site Plan' }, { message: `delete the Site Plan file on ${NF1}` });
  const pg = await docsApi('DELETE', '/api/documents?division=turf&id=d-plan', null, 'alex.r');
  ok('(setup) deleted on the page meanwhile', pg.statusCode === 200, pg.body);
  const gr = gd.card ? await confirm('alex.r', gd.card, { confirmText: 'Site Plan.pdf' }) : null;
  ok('  the confirm: done, saying it was already in the trash, no Undo', gr && gr.statusCode === 200 && gr.body.card.status === 'done'
    && /already in the trash/.test(gr.body.card.result.message) && !gr.body.card.result.undo.offered, gr && gr.body);
  await docsApi('PATCH', '/api/documents?division=turf&id=d-plan', { restore: true }, 'alex.r');
  const gen = await propose('alex.r', 'propose_document_delete', { job: 'General', file: 'Shop Safety Plan' }, { message: 'delete the Shop Safety Plan file from the General documents' });
  ok('a General / Non-Job area file: a card naming the area', gen.card && blockRow(gen.card, 'job').after === 'General / Non-Job', gen.error || gen.card);
  const gc = gen.card ? await confirm('alex.r', gen.card, { confirmText: 'Shop Safety Plan.pdf' }) : null;
  ok('  confirmed; what it touched is the General area (no job)', gc && gc.body.card.status === 'done' && flat(gc.body.card.result.touched.projectIds) === '[]'
    && flat(gc.body.card.result.touched.documentIds) === '["d-gen"]', gc && gc.body);
  await docsApi('PATCH', '/api/documents?division=turf&id=d-gen', { restore: true }, 'alex.r');
  const gu = gen.card ? await undo('alex.r', gen.card) : null;
  ok('  restored on the page since: Undo refused, nothing to undo', gu && gu.statusCode === 409 && /back in Documents/.test(gu.body.error || ''), gu && gu.body);
}

// ── Documents: a new folder ─────────────────────────────────────────────────

async function docFolder() {
  section('Documents: a new folder (who may)');
  const msg = `make a folder called Field Reports in the ${NF1} documents`;
  const input = { job: NF1, name: 'Field Reports' };
  for (const [user, who] of [['lee.k', 'level 1'], ['pat.s', 'sales']]) {
    const r = await propose(user, 'propose_document_folder', input, { message: msg });
    ok(`${who}: no card`, !r.card && r.error, r.error || (r.card && r.card.status));
  }
  const p = await propose('jordan.m', 'propose_document_folder', input, { message: msg });
  ok('level 2: a card, the name, the job and where it goes', p.card && p.card.kind === 'docs.folder.create' && blockRow(p.card, 'name').after === 'Field Reports'
    && blockRow(p.card, 'job').after === `${NF1} (24-101)` && blockRow(p.card, 'parent').after === `Documents › ${NF1} (24-101)`, p.error || p.card);
  if (!p.card) return;
  ok('  and it says level 2 gets no Undo', /No Undo at your level: a level 3 or admin can delete it while it is empty/.test(sectionText(p.card, 'afterwards')), p.card.sections);
  ok('  only its rows', flat(rowKeys(p.card)) === '["name","job","parent"]' && flat(sectionKeys(p.card)) === '["afterwards"]', [rowKeys(p.card), sectionKeys(p.card)]);
  const [c1, c2] = await Promise.all([confirm('jordan.m', p.card), confirm('jordan.m', p.card)]);
  const made = await folderNamed('nf1', 'Field Reports', null);
  ok('two confirms at once: one folder, at the top of the job\'s Documents', c1.body.card.status === 'done' && c2.body.card.status === 'done' && made
    && (await q("SELECT COUNT(*)::int AS n FROM project_folders WHERE company_code = $1 AND lower(name) = 'field reports'", [CO]))[0].n === 1, [c1.body, c2.body]);
  ok('  no Undo offered, with the note', !c1.body.card.result.undo.offered && /level 3 or admin can delete the folder/.test(c1.body.card.result.undo.note || ''), c1.body.card.result.undo);
  ok('  what it touched: the job\'s Documents', c1.body.card.result.touched.kind === 'doc' && flat(c1.body.card.result.touched.projectIds) === '["nf1"]', c1.body.card.result.touched);
  const au = await auditOf(p.card.id);
  ok('  the audit log holds the new folder, marked as Mathis\'s', au.some(a => a.action === 'FOLDER_CREATE' && a.folder_id === made.id && a.detail.via === 'mathis' && a.actor === 'jordan.m'), au);
  const nu = await undo('jordan.m', p.card);
  ok('  an Undo asked anyway is refused', nu.statusCode === 403, nu.body);
  const dup = await propose('jordan.m', 'propose_document_folder', input, { message: msg });
  ok('the same name again: refused with the handler\'s words', !dup.card && /^A folder with that name already exists here\./.test(dup.error || ''), dup.error || dup.card);

  section('Documents: a folder inside another, Undo at level 3');
  const inMsg = `add a folder Warranty inside the Closeout folder on ${NF1}`;
  const w = await propose('sam.t', 'propose_document_folder', { job: NF1, name: 'Warranty', parent: 'Closeout' }, { message: inMsg });
  ok('level 3: a card inside Closeout, with Undo said', w.card && /Closeout$/.test(blockRow(w.card, 'parent').after)
    && /Undo \(level 3 and admins, for 24 hours while it is still empty\) deletes it again/.test(sectionText(w.card, 'afterwards')), w.error || w.card);
  const wc = w.card ? await confirm('sam.t', w.card) : null;
  const warranty = await folderNamed('nf1', 'Warranty', FOLDER.Closeout);
  ok('  confirmed, inside Closeout, Undo offered', wc && wc.body.card.status === 'done' && warranty && wc.body.card.result.undo.offered, wc && wc.body);
  const wu = w.card ? await undo('sam.t', w.card) : null;
  ok('Undo opens a red card typed by the folder\'s name', wu && wu.statusCode === 200 && wu.body.card.kind === 'docs.folder.delete' && wu.body.card.danger
    && wu.body.card.confirm.typed === 'Warranty', wu && wu.body);
  const wx = wu && wu.body.card ? await confirm('sam.t', wu.body.card, { confirmText: 'warranty' }) : null;
  ok('  its confirm deletes the empty folder', wx && wx.body.card.status === 'done' && !(await folderNamed('nf1', 'Warranty')), wx && wx.body);
  ok('  and the audit log says so', (await auditOf(wu.body.card.id)).some(a => a.action === 'FOLDER_DELETE' && a.detail.via === 'mathis'));

  section('Documents: a folder made meanwhile, a folder filled since, an unopened job, the General area');
  const cp = await propose('sam.t', 'propose_document_folder', { job: NF1, name: 'Closeout Photos', parent: 'Closeout' },
    { message: `add a folder Closeout Photos inside the Closeout folder on ${NF1}` });
  const pg = await docsApi('POST', '/api/documents?division=turf&folder=1&projectId=nf1', { name: 'Closeout Photos', parentId: FOLDER.Closeout }, 'alex.r');
  ok('(setup) the same folder made on the page meanwhile', pg.statusCode === 201, pg.body);
  const cs = cp.card ? await confirm('sam.t', cp.card) : null;
  ok('the confirm: stale, saying it was made since, and nothing made twice', cs && cs.statusCode === 409 && cs.body.card.status === 'stale'
    && /was made there since this card was/.test(flat(cs.body)) && (await q("SELECT COUNT(*)::int AS n FROM project_folders WHERE company_code = $1 AND name = 'Closeout Photos'", [CO]))[0].n === 1,
  cs && cs.body);
  if (cs && cs.body.next && cs.body.next.status === 'proposed') await cancel('sam.t', cs.body.next);
  const ins = await propose('sam.t', 'propose_document_folder', { job: NF1, name: 'Inspections' }, { message: `make a folder called Inspections on ${NF1}` });
  const ic = ins.card ? await confirm('sam.t', ins.card) : null;
  const insp = await folderNamed('nf1', 'Inspections');
  ok('(setup) Inspections made', ic && ic.body.card.status === 'done' && insp, ic && ic.body);
  await docsApi('PATCH', '/api/documents?division=turf&id=d-plan', { addFolderId: insp.id }, 'alex.r');
  const iu = await undo('sam.t', ins.card);
  ok('a folder a file was filed in since: Undo refused', iu.statusCode === 409 && /holds files or folders now/.test(iu.body.error || ''), iu.body);
  const rv = await propose('alex.r', 'propose_document_folder', { job: RV, name: 'Bid Docs', parent: 'Contract' }, { message: `add a folder Bid Docs inside Contract on ${RV}` });
  ok('a job whose Documents tab was never opened: refused, saying to open it once', !rv.card && /open it once/i.test(rv.error || ''), rv.error || rv.card);
  const gq = await propose('alex.r', 'propose_document_folder', { job: 'General', name: 'Yard Photos' }, { message: 'make a folder called Yard Photos in the General documents' });
  ok('the General area of a login in four divisions: asked which division', gq.card && gq.card.status === 'needs' && gq.card.needs.field === 'division', gq.error || gq.card);
  await cancel('alex.r', gq.card);
  const gen = await propose('alex.r', 'propose_document_folder', { division: 'turf', job: 'General', name: 'Yard Photos' }, { message: 'make a folder called Yard Photos in the Turf General documents' });
  const gc = gen.card ? await confirm('alex.r', gen.card) : null;
  ok('the General / Non-Job area: made there, touching no job', gc && gc.body.card.status === 'done' && await folderNamed(null, 'Yard Photos')
    && flat(gc.body.card.result.touched.projectIds) === '[]', gc && gc.body);
}

// ── Deadlines ───────────────────────────────────────────────────────────────

async function deadlinesNow(division) {
  const r = await dlApi('GET', `/api/deadlines?division=${division}`, null, 'alex.r');
  return (r.body && r.body.deadlines) || [];
}
const dayOf = v => (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v || '').slice(0, 10));

async function deadlineCreate() {
  section('Deadlines: who may post one (the Home tab of each page)');
  const turf = { division: 'turf', message: 'Field 1 seam check' };
  const turfMsg = 'add a deadline on the turf home tab: Field 1 seam check';
  const pav = { division: 'paving', message: `${HC} submittals`, date: '1/15', job: HC };
  const pavMsg = `add a deadline on the paving home tab for the ${HC} submittals on 1/15`;
  for (const [user, inp, m, who, why] of [
    ['jordan.m', turf, turfMsg, 'Turf level 2 (no Home tab)', /shown to level 3 and admin only/],
    ['lee.k', pav, pavMsg, 'Paving level 1 (no Home tab)', /shown to level 2 and up only/],
    ['pat.s', pav, pavMsg, 'Paving sales', /shown to level 2 and up only/],
    ['pat.s', turf, turfMsg, 'Turf sales', /shown to level 3 and admin only/],
    ['kim.k', pav, pavMsg, 'a login without Paving', /do not have access to Paving/],
  ]) {
    const r = await propose(user, 'propose_deadline', inp, { message: m });
    ok(`${who}: no card`, !r.card && why.test(r.error || ''), r.error || (r.card && r.card.status));
  }
  for (const [user, inp, m, who] of [['sam.t', turf, turfMsg, 'Turf level 3'], ['plat.a', turf, turfMsg, 'a platform admin']]) {
    const r = await propose(user, 'propose_deadline', inp, { message: m });
    ok(`${who}: a card`, r.card && r.card.status === 'proposed', r.error || r.card);
    await cancel(user, r.card);
  }
  const ask = await propose('jordan.m', 'propose_deadline', { message: 'crew meeting notes due' }, { message: 'add a deadline: crew meeting notes due' });
  ok('no division named, two allowed: asked which, Paving or Kiewit Pinetree (never Turf)', ask.card && ask.card.status === 'needs'
    && flat(ask.card.needs.choices.map(c => c.value).sort()) === '["Kiewit Pinetree","Paving"]', ask.error || ask.card);
  await cancel('jordan.m', ask.card);

  section('Deadlines: level 2 posts one on Paving');
  const p = await propose('jordan.m', 'propose_deadline', pav, { message: pavMsg });
  ok('a card: the words, the date, the job and its author', p.card && p.card.kind === 'deadline.create' && p.card.division === 'paving'
    && blockRow(p.card, 'message').after === `${HC} submittals` && blockRow(p.card, 'date').after === 'Jan 15, 2027'
    && blockRow(p.card, 'job').after === HC && blockRow(p.card, 'author').after === 'jordan.m', p.error || p.card);
  if (!p.card) return;
  ok('  only those rows, and it says level 2 gets no Undo', flat(rowKeys(p.card)) === '["message","date","job","author"]' && flat(sectionKeys(p.card)) === '["afterwards"]'
    && /No Undo at your level: a Paving admin can delete it on the Home tab/.test(sectionText(p.card, 'afterwards')), p.card);
  ok('  and, the job having no end date, that it is the job\'s deadline on the Schedule tab too',
    /Hillcrest Lot has no end date, so the Schedule tab takes its deadline from the Home tab's deadlines: this one counts there too/.test(sectionText(p.card, 'afterwards')),
    sectionText(p.card, 'afterwards'));
  const [c1, c2] = await Promise.all([confirm('jordan.m', p.card), confirm('jordan.m', p.card)]);
  const now = (await deadlinesNow('paving')).filter(d => d.message === `${HC} submittals`);
  ok('two confirms at once: both done, one deadline', c1.body.card.status === 'done' && c2.body.card.status === 'done' && now.length === 1, [c1.body, c2.body, now]);
  const d = now[0] || {};
  ok('  as the card showed it, read back through the page\'s GET', dayOf(d.deadline_date) === '2027-01-15' && d.project_name === HC && d.author_user === 'jordan.m', d);
  ok('  on Paving only', !(await deadlinesNow('turf')).length && !(await deadlinesNow('kiewit')).length);
  const done = c1.body.card;
  ok('  the result: posted, no Undo offered, what it touched', /Posted the deadline "Hillcrest Lot submittals" on the Paving Home tab/.test(done.result.message)
    && !done.result.undo.offered && /Paving admin can delete the deadline/.test(done.result.undo.note || '')
    && done.result.touched.kind === 'deadline' && flat(done.result.touched.divisions) === '["paving"]' && flat(done.result.touched.ids) === flat([String(d.id)]), done.result);
  const ex = (await logOf(p.card.id)).find(e => e.event === 'executed');
  ok('  the log names the handler and the call', ex && ex.detail.handler === 'deadlines' && ex.detail.method === 'POST' && ex.detail.confirmer === 'jordan.m', ex && ex.detail);
  const nu = await undo('jordan.m', p.card);
  ok('  an Undo asked anyway is refused', nu.statusCode === 403, nu.body);

  section('Deadlines: a card moved out of sight, a near copy, Kiewit, a level taken away');
  await setRoles('jordan.m', { turf: 'level2', paving: 'level1', kiewit: 'level2' });
  try {
    const t = await act('GET', `/api/ai/mathis-actions?thread=${p.thread}`, null, 'jordan.m');
    ok('moved to Paving level 1 (no Home tab): its card there carries no words of the deadline', t.statusCode === 200 && t.body.cards.length >= 1
      && !/Hillcrest Lot submittals/.test(flat(t.body)), t.body);
  } finally { await setRoles('jordan.m', PEOPLE['jordan.m'].roles); }
  const nmsg = `add a deadline on the paving home tab: ${HC} curb inspection on 1/22`;
  const ninp = { division: 'paving', message: `${HC} curb inspection`, date: '1/22' };
  const n1 = await propose('jordan.m', 'propose_deadline', ninp, { message: nmsg });
  const pg = await dlApi('POST', '/api/deadlines?division=paving', { message: `${HC} curb inspection`, deadline_date: '2027-01-22', project_name: '' }, 'pave.a');
  ok('(setup) a colleague posts the same words and date on the page meanwhile', pg.statusCode === 201, pg.body);
  const ns = n1.card ? await confirm('jordan.m', n1.card) : null;
  ok('the confirm: stale (posted by pave.a since the card was made), never posted twice', ns && ns.statusCode === 409 && ns.body.card.status === 'stale'
    && /by pave\.a since this card was made/.test(flat(ns.body)) && (await deadlinesNow('paving')).filter(x => x.message === `${HC} curb inspection`).length === 1, ns && ns.body);
  const next = ns && ns.body.next;
  ok('  the card made again warns that the Home tab has it already', next && next.status === 'proposed' && /already has a deadline with these words and this date \(posted by pave\.a\)/.test(flat(next.warnings)),
    next);
  // That card, confirmed: the copy it warned of is one the user chose to
  // post beside, however recently it was posted.
  const nn = next ? await confirm('jordan.m', next) : null;
  ok('  confirmed: posted beside the copy it warned of', nn && nn.body.card.status === 'done'
    && (await deadlinesNow('paving')).filter(x => x.message === `${HC} curb inspection`).length === 2, nn && nn.body);
  // A colleague's copy posted after the card was made, minutes before the
  // confirm: still stale. Read by the deadlines' numbers, never by a clock.
  const omsg = `add a deadline on the paving home tab: ${HC} sealcoat walk on 1/23`;
  const o1 = await propose('jordan.m', 'propose_deadline', { division: 'paving', message: `${HC} sealcoat walk`, date: '1/23' }, { message: omsg });
  const og = await dlApi('POST', '/api/deadlines?division=paving', { message: `${HC} sealcoat walk`, deadline_date: '2027-01-23', project_name: '' }, 'pave.a');
  ok('(setup) a colleague posts the same words and date, two minutes before the confirm', og.statusCode === 201 && o1.card, [og.body, o1.error]);
  await pool.query(`UPDATE deadlines SET created_at = created_at - interval '2 minutes' WHERE id = $1`, [og.body && og.body.deadline && og.body.deadline.id]);
  const oc = o1.card ? await confirm('jordan.m', o1.card) : null;
  ok('  the confirm: stale, never posted twice', oc && oc.statusCode === 409 && oc.body.card.status === 'stale' && /by pave\.a since this card was made/.test(flat(oc.body))
    && (await deadlinesNow('paving')).filter(x => x.message === `${HC} sealcoat walk`).length === 1, oc && oc.body);
  if (oc && oc.body.next) await cancel('jordan.m', oc.body.next);
  const kmsg = `add a deadline on the kiewit home tab for the ${PY} pour on 1/20`;
  const k = await propose('jordan.m', 'propose_deadline', { division: 'kiewit', message: `${PY} pour`, date: '1/20', job: PY }, { message: kmsg });
  ok('Kiewit Pinetree level 2: a card', k.card && k.card.division === 'kiewit', k.error || k.card);
  ok('  its job has an end date: no Schedule line', k.card && !/Schedule tab/.test(sectionText(k.card, 'afterwards')), k.card && k.card.sections);
  await setRoles('jordan.m', { turf: 'level2', paving: 'level2', kiewit: 'level1' });
  const kd = k.card ? await confirm('jordan.m', k.card) : null;
  ok('  moved to level 1 there before the confirm: refused, nothing posted', kd && kd.statusCode === 403 && kd.body.card.status === 'refused' && !(await deadlinesNow('kiewit')).length, kd && kd.body);
  await setRoles('jordan.m', PEOPLE['jordan.m'].roles);
  const k2 = await propose('jordan.m', 'propose_deadline', { division: 'kiewit', message: `${PY} pour`, date: '1/20', job: PY }, { message: kmsg });
  const kc = k2.card ? await confirm('jordan.m', k2.card) : null;
  ok('  as level 2 again: posted on Kiewit Pinetree', kc && kc.body.card.status === 'done' && (await deadlinesNow('kiewit')).some(x => x.message === `${PY} pour` && dayOf(x.deadline_date) === '2027-01-20'),
    kc && kc.body);

  section('Deadlines: an admin posts one, and Undo deletes it');
  const amsg = `add a deadline on the paving home tab: ${HC} striping by 2/3`;
  const a = await propose('alex.r', 'propose_deadline', { division: 'paving', message: `${HC} striping`, date: '2/3' }, { message: amsg });
  ok('an admin card says Undo deletes it again', a.card && /Undo \(Paving admins, for 24 hours while it is still there\) deletes it again/.test(sectionText(a.card, 'afterwards')), a.error || a.card);
  const ac = a.card ? await confirm('alex.r', a.card) : null;
  ok('  confirmed, Undo offered', ac && ac.body.card.status === 'done' && ac.body.card.result.undo.offered, ac && ac.body);
  const au = await undo('alex.r', a.card);
  ok('Undo opens a red delete card typed by its words', au.statusCode === 200 && au.body.card.kind === 'deadline.delete' && au.body.card.danger
    && au.body.card.confirm.typed === `${HC} striping`, au.body);
  const ax = au.body.card ? await confirm('alex.r', au.body.card, { confirmText: 'hillcrest lot striping' }) : null;
  ok('  its confirm deletes it', ax && ax.body.card.status === 'done' && !(await deadlinesNow('paving')).some(x => x.message === `${HC} striping`), ax && ax.body);
  const b = await propose('alex.r', 'propose_deadline', { division: 'paving', message: `${HC} sealcoat`, date: '2/10' }, { message: `add a deadline on the paving home tab: ${HC} sealcoat by 2/10` });
  const bc = b.card ? await confirm('alex.r', b.card) : null;
  ok('(setup) another posted', bc && bc.body.card.status === 'done', bc && bc.body);
  await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [b.card.id]);
  const late = await undo('alex.r', b.card);
  ok('Undo after 24 hours is refused', late.statusCode === 409 && /24 hours, and that time is up/.test(late.body.error || ''), late.body);
  const nd = await propose('alex.r', 'propose_deadline', { division: 'paving', message: `${HC} sealcoat`, date: '2/11' }, { message: `add a deadline on the paving home tab: ${HC} sealcoat by 2/11` });
  ok('a date not typed is never used (2/11 typed, so 2/11 it is)', nd.card && blockRow(nd.card, 'date').after === 'Feb 11, 2027', nd.error || nd.card);
  await cancel('alex.r', nd.card);
  const bad = await propose('alex.r', 'propose_deadline', { division: 'paving', message: `${HC} sealcoat`, date: '2/12' }, { message: `add a deadline on the paving home tab: ${HC} sealcoat by 2/11` });
  ok('  and a date the user did not type makes no card', !bad.card && /not in what they typed/.test(bad.error || ''), bad.error || bad.card);
}

async function deadlineDelete() {
  section('Deadlines: who may delete one (a division admin)');
  const LONG = `${HC} final paving walkthrough with the owner and the engineer of record`;
  await dlApi('POST', '/api/deadlines?division=turf', { message: 'Field 1 punch list', deadline_date: '2027-01-08', project_name: NF1 }, 'alex.r');
  await dlApi('POST', '/api/deadlines?division=paving', { message: LONG, deadline_date: '2027-02-01', project_name: HC }, 'jordan.m');
  const tmsg = 'delete the Field 1 punch list deadline on the turf home tab';
  const tin = { division: 'turf', deadline: 'Field 1 punch list' };
  const s3 = await propose('sam.t', 'propose_deadline_delete', tin, { message: tmsg });
  ok('Turf level 3: refused', !s3.card && /Only a Turf Management admin can delete a deadline/.test(s3.error || ''), s3.error || s3.card);
  const pmsg = 'delete the final paving walkthrough deadline on the paving home tab';
  const pin = { division: 'paving', deadline: 'final paving walkthrough' };
  const ta = await propose('turf.a', 'propose_deadline_delete', pin, { message: pmsg });
  ok('a Turf admin who is Paving level 3: refused on Paving', !ta.card && /Only a Paving admin/.test(ta.error || ''), ta.error || ta.card);
  const j2 = await propose('jordan.m', 'propose_deadline_delete', pin, { message: pmsg });
  ok('Paving level 2 (who posted it): refused', !j2.card && /Only a Paving admin/.test(j2.error || ''), j2.error || j2.card);

  section('Deadlines: a Paving admin deletes one');
  const p = await propose('pave.a', 'propose_deadline_delete', pin, { message: pmsg });
  const typed = LONG.slice(0, 60).trim();
  ok('a red card, typed by its words as the card shows them (the first 60 characters)', p.card && p.card.danger && p.card.kind === 'deadline.delete'
    && p.card.confirm.typed === typed, p.error || p.card);
  if (!p.card) return;
  ok('  the Schedule loses it too (its job has no end date)', /Hillcrest Lot has no end date, so the Schedule tab takes its deadline from the Home tab's deadlines: this one stops counting there/
    .test(sectionText(p.card, 'afterwards')), p.card.sections);
  ok('  its words, date, job and author', blockRow(p.card, 'message').after === LONG && blockRow(p.card, 'date').after === 'Feb 1, 2027'
    && blockRow(p.card, 'job').after === HC && blockRow(p.card, 'author').after === 'jordan.m'
    && flat(rowKeys(p.card)) === '["message","date","job","author"]', p.card.blocks);
  const wrong = await confirm('pave.a', p.card, { confirmText: 'final paving walkthrough' });
  ok('the wrong words typed: refused, nothing deleted', wrong.statusCode === 400 && (await deadlinesNow('paving')).some(x => x.message === LONG), wrong.body);
  const good = await confirm('pave.a', p.card, { confirmText: typed.toUpperCase() });
  ok('the words typed: deleted', good.statusCode === 200 && good.body.card.status === 'done' && !(await deadlinesNow('paving')).some(x => x.message === LONG), good.body);
  ok('  Undo offered, and what it touched', good.body.card.result.undo.offered && good.body.card.result.touched.kind === 'deadline', good.body.card.result);
  const u = await undo('pave.a', p.card);
  ok('Undo opens a card posting it again, saying who posted the one deleted', u.statusCode === 200 && u.body.card.kind === 'deadline.restore'
    && /with you as its author \(jordan\.m posted the one deleted\)/.test(flat(u.body.card.notes)), u.body);
  ok('  and that it counts on the Schedule tab again', u.body.card && /this one counts there too/.test(sectionText(u.body.card, 'afterwards')), u.body.card && u.body.card.sections);
  const ur = u.body.card ? await confirm('pave.a', u.body.card) : null;
  const again = (await deadlinesNow('paving')).find(x => x.message === LONG);
  ok('  its confirm posts the same words, date and job again (a new deadline, pave.a its author)', ur && ur.body.card.status === 'done' && again
    && dayOf(again.deadline_date) === '2027-02-01' && again.project_name === HC && again.author_user === 'pave.a', [ur && ur.body, again]);
  const twice = await undo('pave.a', p.card);
  ok('  the delete\'s Undo again: refused, it is on the Home tab again', twice.statusCode === 409 && /on the Home tab again/.test(twice.body.error || ''), twice.body);

  section('Deadlines: one already deleted on the page');
  const a = await propose('alex.r', 'propose_deadline_delete', tin, { message: tmsg });
  ok('a Turf admin: a card', a.card && a.card.confirm.typed === 'Field 1 punch list', a.error || a.card);
  const id = ((await deadlinesNow('turf')).find(x => x.message === 'Field 1 punch list') || {}).id;
  await dlApi('DELETE', `/api/deadlines?division=turf&id=${id}`, null, 'alex.r');
  const g = a.card ? await confirm('alex.r', a.card, { confirmText: 'Field 1 punch list' }) : null;
  ok('the confirm: done, saying it was already deleted, no Undo', g && g.statusCode === 200 && g.body.card.status === 'done'
    && /already deleted/.test(g.body.card.result.message) && !g.body.card.result.undo.offered, g && g.body);
}

// ── The hours a work day ────────────────────────────────────────────────────

async function hoursNow() { return M.readSettings(pool_sql, CO); }

async function hours() {
  section('The hours a work day: who may (a company admin who opens Executive, as the page)');
  const msg = 'set hours a work day to 9';
  const input = { hours_per_day: 9 };
  for (const [user, who, why] of [
    ['pave.a', 'a Paving admin whose role is level 3', /Only a company admin/],
    ['sam.t', 'level 3', /Only a company admin/],
    ['jordan.m', 'level 2', /Only a company admin/],
    ['lee.k', 'level 1', /Only a company admin/],
    ['pat.s', 'sales', /Only a company admin/],
    ['turf.a', 'a company admin who does not open Executive', /Executive division's Equipment tab/],
  ]) {
    const r = await propose(user, 'propose_hours_per_work_day', input, { message: msg });
    ok(`${who}: no card`, !r.card && why.test(r.error || ''), r.error || (r.card && r.card.status));
  }
  const pl = await propose('plat.a', 'propose_hours_per_work_day', input, { message: msg });
  ok('a platform admin: a card', pl.card && pl.card.status === 'proposed', pl.error || pl.card);
  await cancel('plat.a', pl.card);
  const nt = await propose('alex.r', 'propose_hours_per_work_day', { hours_per_day: 10 }, { message: msg });
  ok('a number the user did not type: no card', !nt.card && /not in what they typed/.test(nt.error || ''), nt.error || nt.card);
  const big = await propose('alex.r', 'propose_hours_per_work_day', { hours_per_day: 25 }, { message: 'set hours a work day to 25' });
  ok('more than 24: refused', !big.card && /from 0\.5 to 24/.test(big.error || ''), big.error || big.card);

  section('The hours a work day: changed, stale, Undo');
  const p = await propose('alex.r', 'propose_hours_per_work_day', input, { message: msg });
  ok('a company admin: a card of the hours alone, before and after', p.card && p.card.kind === 'equipment.hours-per-day' && p.card.division === 'company'
    && flat(rowKeys(p.card)) === '["hours"]' && blockRow(p.card, 'hours').before === '8 hours' && blockRow(p.card, 'hours').after === '9 hours'
    && !/\$|cost of|rate/i.test(flat(p.card.blocks)), p.error || p.card);
  if (!p.card) return;
  const pg = await eqApi('PUT', '/api/equipment-utilization', { hoursPerDay: 10 }, 'alex.r');
  ok('(setup) changed to 10 on the Executive Equipment tab meanwhile', pg.statusCode === 200, pg.body);
  const s = await confirm('alex.r', p.card);
  ok('the confirm: stale, nothing written', s.statusCode === 409 && s.body.card.status === 'stale' && (await hoursNow()).hoursPerDay === 10, s.body);
  const next = s.body.next;
  ok('  the card made again: 10 hours to 9', next && blockRow(next, 'hours').before === '10 hours' && blockRow(next, 'hours').after === '9 hours', next);
  if (!next) return;
  const [c1, c2] = await Promise.all([confirm('alex.r', next), confirm('alex.r', next)]);
  ok('two confirms at once: both done, written once', c1.body.card.status === 'done' && c2.body.card.status === 'done'
    && (await logOf(next.id)).filter(e => e.event === 'executed').length === 1, [c1.body, c2.body]);
  const got = await eqApi('GET', '/api/equipment-utilization?division=all', null, 'alex.r');
  ok('  as the card showed it, read back through the page\'s GET', (await hoursNow()).hoursPerDay === 9 && got.statusCode === 200 && got.body.hoursPerDay === 9,
    [got.statusCode, got.body && got.body.hoursPerDay]);
  ok('  the result says so, offers Undo, and touched the company setting', /Set the company's hours a work day to 9 hours \(it was 10 hours\)/.test(c1.body.card.result.message)
    && c1.body.card.result.undo.offered && c1.body.card.result.touched.kind === 'equipment-hours' && flat(c1.body.card.result.touched.divisions) === '["company"]',
  c1.body.card.result);
  const ex = (await logOf(next.id)).find(e => e.event === 'executed');
  ok('  the log names the handler and the call', ex && ex.detail.handler === 'equipment-utilization' && ex.detail.method === 'PUT', ex && ex.detail);
  const u = await undo('alex.r', next);
  ok('Undo opens a card back to 10 hours', u.statusCode === 200 && u.body.card.kind === 'equipment.hours-per-day' && blockRow(u.body.card, 'hours').after === '10 hours', u.body);
  const uc = u.body.card ? await confirm('alex.r', u.body.card) : null;
  ok('  and its confirm sets it', uc && uc.body.card.status === 'done' && (await hoursNow()).hoursPerDay === 10, uc && uc.body);
  const h = await propose('alex.r', 'propose_hours_per_work_day', { hours_per_day: 7.5 }, { message: 'change the hours per day to 7.5' });
  const hc = h.card ? await confirm('alex.r', h.card) : null;
  ok('(setup) 7.5 hours', hc && hc.body.card.status === 'done' && (await hoursNow()).hoursPerDay === 7.5, hc && hc.body);
  await eqApi('PUT', '/api/equipment-utilization', { hoursPerDay: 8 }, 'alex.r');
  const ch = await undo('alex.r', h.card);
  ok('Undo refused once it changed since', ch.statusCode === 409 && /changed since, so Undo is no longer offered/.test(ch.body.error || ''), ch.body);
  const h2 = await propose('alex.r', 'propose_hours_per_work_day', { hours_per_day: 9 }, { message: msg });
  const h2c = h2.card ? await confirm('alex.r', h2.card) : null;
  ok('(setup) 9 hours', h2c && h2c.body.card.status === 'done', h2c && h2c.body);
  await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [h2.card.id]);
  const old = await undo('alex.r', h2.card);
  ok('Undo after 24 hours is refused', old.statusCode === 409 && /24 hours, and that time is up/.test(old.body.error || ''), old.body);
  const h3 = await propose('alex.r', 'propose_hours_per_work_day', { hours_per_day: 8 }, { message: 'set hours a work day to 8' });
  await setRoles('alex.r', Object.assign({}, PEOPLE['alex.r'].roles, { turf: 'level3' }));
  const dm = h3.card ? await confirm('alex.r', h3.card) : null;
  ok('a login no longer a company admin before the confirm: refused, nothing written', dm && dm.statusCode === 403 && dm.body.card.status === 'refused'
    && (await hoursNow()).hoursPerDay === 9, dm && dm.body);
  await setRoles('alex.r', PEOPLE['alex.r'].roles);
}

// ── The chat turn ───────────────────────────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user);
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G2_TOOL = /^propose_(document_|deadline|hours_per_work_day)/;

async function chat() {
  section('The chat turn: which turns get these tools');
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const cases = [
    // [message, user, renders, wanted (all must be offered), unwanted (none may be)]
    ['rename the file Geotech Report to Geotech Report Rev B', 'alex.r', CONSOLE, ['propose_document_po_link'], ['propose_document_delete']],
    [`link the Turf Spec Sheet file on ${NF1} to PO-0042`, 'jordan.m', CONSOLE, ['propose_document_po_link'], ['propose_document_delete']],
    [`delete the Site Plan.pdf file from the ${NF1} documents`, 'alex.r', CONSOLE, ['propose_document_delete'], []],
    [`make a folder called Permits Archive in the ${NF1} documents`, 'jordan.m', CONSOLE, ['propose_document_folder'], ['propose_document_delete']],
    ['add a deadline for the Oak Street submittals on 1/15', 'alex.r', CONSOLE, ['propose_deadline'], ['propose_deadline_delete']],
    ['delete the submittals deadline on the Home tab', 'alex.r', CONSOLE, ['propose_deadline_delete'], []],
    ['set hours a work day to 9', 'alex.r', CONSOLE, ['propose_hours_per_work_day'], []],
    ['which documents are on the Oak Street job?', 'alex.r', CONSOLE, [], null],
    ['what deadlines are coming up?', 'alex.r', CONSOLE, [], null],
    ['what is the hours per day setting?', 'alex.r', CONSOLE, [], null],
    ['how do I add a deadline?', 'alex.r', CONSOLE, [], null],
    ['rename the file Geotech Report to Geotech Report Rev B', 'alex.r', OLD, [], null],
    ['add a deadline for the Oak Street submittals on 1/15', 'alex.r', OLD, [], null],
    ['set hours a work day to 9', 'alex.r', OLD, [], null],
    [`make a folder called Permits Archive in the ${NF1} documents`, 'lee.k', CONSOLE, [], null],
    ['add a deadline for the Oak Street submittals on 1/15', 'pat.s', CONSOLE, [], null],
    ['set hours a work day to 9', 'pave.a', CONSOLE, [], null],
    // A read asked for ("the link", "take a look ... off"), a machine's hours logged: none of these tools.
    ['send me the link to the Geotech Report.pdf', 'alex.r', CONSOLE, [], null],
    ['take a look at the drawings for Riverside, something seems off', 'alex.r', CONSOLE, [], null],
    ['log 8 hours a day on the Cat 315 excavator this week', 'alex.r', CONSOLE, [], null],
    ['record 10 hours per day for the loader on Riverside', 'alex.r', CONSOLE, [], null],
    // The link deleted, a file out of a folder: never the file's delete.
    ['delete the link between the Geotech Report.pdf and PO-0042', 'alex.r', CONSOLE, [], ['propose_document_delete']],
    ['remove the Geotech Report.pdf from the Submittals folder', 'alex.r', CONSOLE, [], ['propose_document_delete']],
  ];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G2_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, mine.length === 0, got);
    else ok(`${label}: ${want.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  await ask('jordan.m', { message: 'delete the submittals deadline on the Home tab', renders: CONSOLE, turnId: turnId() });
  ok('level 2 is not offered the deadline delete it may not make', !offered().includes('propose_deadline_delete'), offered());
  await ask('sam.t', { message: 'add a deadline for the Oak Street submittals on 1/15', renders: CONSOLE, turnId: turnId() });
  ok('Turf level 3 (Turf\'s Home tab) is offered the deadline tool', offered().includes('propose_deadline'), offered());

  section('The chat turn: a card through the model');
  const tid = turnId();
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_deadline', input: { division: 'paving', message: `${HC} punch walk`, date: '3/2', job: HC } }], stop: 'tool_use' }
    : { text: 'The card is ready to confirm.', stop: 'end_turn' };
  const msg = `add a deadline on the paving home tab for the ${HC} punch walk on 3/2`;
  const r1 = await ask('alex.r', { message: msg, renders: CONSOLE, turnId: tid, today: TODAY });
  ok('the card comes back with the answer', r1.statusCode === 200 && r1.body.proposals && r1.body.proposals.length === 1
    && r1.body.proposals[0].kind === 'deadline.create' && r1.body.proposals[0].status === 'proposed', r1.body);
  ok('  nothing is posted before the confirm', !(await deadlinesNow('paving')).some(x => x.message === `${HC} punch walk`));
  if (r1.body.proposals && r1.body.proposals[0]) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: r1.body.proposals[0].id, thread: r1.body.threadId });
  // A record's text that tries to steer a delete: not offered to a turn that asked for none, and a call to it is refused.
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_document_delete', input: { job: NF1, file: 'Site Plan' } }], stop: 'tool_use' }
    : { text: 'Done.', stop: 'end_turn' };
  const r2 = await ask('alex.r', { message: `link the Site Plan file on ${NF1} to PO-0042`, renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('a file delete the turn did not ask for makes no card', !(r2.body.proposals || []).length && !(await docRow('d-plan')).deleted_at, r2.body.proposals);
}


// ── G2 fixes: what review found ─────────────────────────────────────────────

async function poFolders(poId) {
  return q('SELECT id, name, project_id, kind FROM project_folders WHERE company_code = $1 AND slug = $2', [CO, 'po-' + poId]);
}
const poOrder = (id, num, project) => ({ id, po_number: num, title: 'Fence stock', supplier: 'Northwind Rebar', status: 'pending', date_created: '2026-12-02',
  project_id: project || '', cost_code: '02-200', sub_code: '10', notes: '', lines: [] });
async function itemOf(cardId) { return (await q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq LIMIT 1', [cardId]))[0] || null; }
// The next turn as the console sends a choice button: the gate, then the tools the model is offered.
async function nextTurnTools(user, thread, message) {
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread });
  const g = intentMod.gate({ message, renders: CONSOLE, threadOwned: true, shared: false, needs: openNeeds, fileCount: 0 });
  return g.offer ? registryMod.toolsFor(await authzOf(user), { del: g.del, kinds: g.kinds, families: g.families, delFamilies: g.delFamilies, po: g.po }).map(t => t.name) : [];
}

async function fixOrdersGone() {
  section('Documents: a link card confirmed after its order was deleted');
  for (const o of [poOrder('o60', 'PO-0060'), poOrder('o61', 'PO-0061', 'nf1'), poOrder('o62', 'PO-0062', 'nf1'), poOrder('o63', 'PO-0063')]) {
    const r = await poPage('POST', '/api/purchase-orders?division=turf', { purchaseOrder: o });
    ok(`(setup) ${o.po_number} on the Turf list`, r.statusCode === 200, r.body);
  }
  await addDoc('d-bid', 'Bid Form.pdf', { project: 'nf1', by: 'alex.r', folder: FOLDER.Contract });
  const p = await propose('alex.r', 'propose_document_po_link', { job: NF1, file: 'Bid Form', link_po: 'PO-0060' }, { message: `link the Bid Form file on ${NF1} to PO-0060` });
  ok('(setup) a card to link Bid Form.pdf to PO-0060', p.card && p.card.status === 'proposed', p.error || p.card);
  const del = await poPage('DELETE', '/api/purchase-orders?division=turf&id=o60', null, 'alex.r');
  ok('(setup) PO-0060 deleted on the PO page', del.statusCode === 200, del.body);
  const c = p.card ? await confirm('alex.r', p.card) : null;
  ok('the confirm: stale, saying the order is gone; nothing linked, and no folder made for the deleted order',
    c && c.statusCode === 409 && c.body.card.status === 'stale' && /PO-0060 is no longer on Turf Management's list\. Nothing was changed\./.test(flat(c.body))
    && !(await linksOf('d-bid', 'po')).length && !(await poFolders('o60')).length, [c && c.body, await linksOf('d-bid', 'po'), await poFolders('o60')]);

  section('Documents: Undo of "take it off the order" after the order was deleted');
  await addDoc('d-sub', 'Submittal Log.pdf', { project: 'nf1', by: 'alex.r', folder: FOLDER.Submittals, links: [['po', 'o61']] });
  const off = await propose('alex.r', 'propose_document_po_link', { job: NF1, file: 'Submittal Log', unlink_po: 'PO-0061' }, { message: `take the Submittal Log file on ${NF1} off PO-0061` });
  const oc = off.card ? await confirm('alex.r', off.card) : null;
  ok('(setup) taken off PO-0061, Undo offered', oc && oc.body.card.status === 'done' && oc.body.card.result.undo.offered, oc && oc.body);
  await poPage('DELETE', '/api/purchase-orders?division=turf&id=o61', null, 'alex.r');
  const u = await undo('alex.r', off.card);
  ok('Undo is refused: the order is no longer on the list', u.statusCode === 409 && /PO-0061 is no longer on Turf Management's list, so Undo cannot put the file back on it/.test(u.body.error || ''), u.body);
  ok('  no link to the deleted order, no folder made for it', !(await linksOf('d-sub', 'po')).length && !(await poFolders('o61')).length);

  section('Documents: an Undo card made while the order was there, confirmed after it was deleted');
  await addDoc('d-note', 'Delivery Note.pdf', { project: 'nf1', by: 'alex.r', folder: FOLDER.Submittals, links: [['po', 'o62']] });
  const off2 = await propose('alex.r', 'propose_document_po_link', { job: NF1, file: 'Delivery Note', unlink_po: 'PO-0062' }, { message: `take the Delivery Note file on ${NF1} off PO-0062` });
  const oc2 = off2.card ? await confirm('alex.r', off2.card) : null;
  const u2 = oc2 ? await undo('alex.r', off2.card) : null;
  ok('(setup) taken off PO-0062, and its Undo card made', u2 && u2.statusCode === 200 && u2.body.card.kind === 'docs.edit', u2 && u2.body);
  await poPage('DELETE', '/api/purchase-orders?division=turf&id=o62', null, 'alex.r');
  const uc2 = u2 && u2.body.card ? await confirm('alex.r', u2.body.card) : null;
  ok('  its confirm: stale, nothing linked, no folder made', uc2 && uc2.statusCode === 409 && uc2.body.card.status === 'stale'
    && /PO-0062 is no longer on Turf Management's list/.test(flat(uc2.body)) && !(await linksOf('d-note', 'po')).length && !(await poFolders('o62')).length,
  uc2 && uc2.body);

  section('Documents: a link card confirmed after its order moved to another job');
  const mv = await propose('alex.r', 'propose_document_po_link', { job: NF1, file: 'Bid Form', link_po: 'PO-0063' }, { message: `link the Bid Form file on ${NF1} to PO-0063` });
  ok('(setup) a card to link Bid Form.pdf to PO-0063 (on no job)', mv.card && mv.card.status === 'proposed', mv.error || mv.card);
  const moved = await poPage('POST', '/api/purchase-orders?division=turf', { purchaseOrder: poOrder('o63', 'PO-0063', 'rv') });
  ok('(setup) PO-0063 put on Riverside on the PO page', moved.statusCode === 200, moved.body);
  const mc = mv.card ? await confirm('alex.r', mv.card) : null;
  ok('the confirm: stale, saying it is on another job now; nothing linked', mc && mc.statusCode === 409 && /PO-0063 is on another job now/.test(flat(mc.body))
    && !(await linksOf('d-bid', 'po')).length, mc && mc.body);
}

async function fixFolders() {
  section('Documents: a new folder on a job whose Documents tab was never opened');
  for (const name of ['Owner Letters', 'Submittals']) {
    const r = await propose('alex.r', 'propose_document_folder', { job: RV, name }, { message: `make a folder called ${name} in the ${RV} documents` });
    ok(`"${name}" at the top of Riverside (never opened): refused, saying to open it once`, !r.card && /standard folders are made the first time its Documents tab is opened\. Open it once/.test(r.error || ''),
      r.error || (r.card && r.card.status));
  }
  ok('  no folder made under Riverside', !(await q("SELECT 1 FROM project_folders WHERE company_code = $1 AND project_id = 'rv'", [CO])).length);

  section('Documents: a new-folder card confirmed after its job\'s folders were taken away');
  const t1 = await docsApi('PUT', '/api/documents?division=turf&projectId=rv', { costCodes: [] });
  ok('(setup) Riverside\'s Documents tab opened', t1.statusCode === 200, t1.body);
  const p1 = await propose('alex.r', 'propose_document_folder', { job: RV, name: 'Owner Letters' }, { message: `make a folder called Owner Letters in the ${RV} documents` });
  ok('(setup) a card', p1.card && p1.card.status === 'proposed', p1.error || p1.card);
  await q("DELETE FROM project_folders WHERE company_code = $1 AND project_id = 'rv'", [CO]);
  const c1 = p1.card ? await confirm('alex.r', p1.card) : null;
  ok('the confirm: stale, saying to open the tab once; nothing made', c1 && c1.statusCode === 409 && /Open it once, then ask again\. Nothing was made\./.test(flat(c1.body))
    && !(await q("SELECT 1 FROM project_folders WHERE company_code = $1 AND project_id = 'rv'", [CO])).length, c1 && c1.body);

  section('Documents: a new-folder card confirmed after its job was deleted');
  await docsApi('PUT', '/api/documents?division=turf&projectId=rv', { costCodes: [] });
  const p2 = await propose('alex.r', 'propose_document_folder', { job: RV, name: 'Owner Letters' }, { message: `make a folder called Owner Letters in the ${RV} documents` });
  ok('(setup) a card', p2.card && p2.card.status === 'proposed', p2.error || p2.card);
  // The job page's delete of a job: its Documents go (DELETE ?project=1), then its blob and its index entry.
  const dj = await docsApi('DELETE', '/api/documents?division=turf&projectId=rv&project=1', null, 'alex.r');
  const rvBlob = (await q('SELECT value FROM app_data WHERE key = $1', [CO + ':fct_project_rv']))[0].value;
  await q("UPDATE app_data SET value = '[\"nf1\"]'::jsonb WHERE key = $1", [CO + ':fct_projects_index']);
  await q('DELETE FROM app_data WHERE key = $1', [CO + ':fct_project_rv']);
  ok('(setup) Riverside deleted', dj.statusCode === 200, dj.body);
  try {
    const c2 = p2.card ? await confirm('alex.r', p2.card) : null;
    ok('the confirm: stale, saying the job is gone; no folder made under it', c2 && c2.statusCode === 409 && /Riverside Complex \(24-118\) is no longer on Turf Management's job list\. Nothing was made\./.test(flat(c2.body))
      && !(await q("SELECT 1 FROM project_folders WHERE company_code = $1 AND project_id = 'rv' AND name = 'Owner Letters'", [CO])).length, c2 && c2.body);
  } finally {
    await q("UPDATE app_data SET value = '[\"nf1\",\"rv\"]'::jsonb WHERE key = $1", [CO + ':fct_projects_index']);
    await q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [CO + ':fct_project_rv', JSON.stringify(rvBlob)]);
  }
}

async function fixDeadlineRetry() {
  const rows = m => q('SELECT id, created_at FROM deadlines WHERE company_code = $1 AND division = $2 AND message = $3 ORDER BY id', [CO, 'turf', m]);
  const firstAttempt = (id, ago) => q(`INSERT INTO mathis_action_log (company_code, action_id, event, user_id, username, division, detail, created_at)
    VALUES ($1, $2, 'confirmed', $3, 'alex.r', 'turf', '{"attempt":1}'::jsonb, NOW() - make_interval(mins => $4::int))`, [CO, id, IDS['alex.r'], ago]);
  const interrupted = id => q("UPDATE mathis_actions SET status = 'interrupted', attempts = 1 WHERE id = $1", [id]);
  const since = (id, ago) => q("UPDATE mathis_action_items SET request = jsonb_set(request, '{since}', to_jsonb((NOW() - make_interval(mins => $2::int))::text)) WHERE action_id = $1", [id, ago]);

  section('Deadlines: Confirm again after an interrupted attempt never claims another card\'s deadline');
  const W1 = 'Fence shop drawings to the owner';
  const m1 = `add a deadline on the turf home tab: ${W1}`;
  const A = await propose('alex.r', 'propose_deadline', { division: 'turf', message: W1 }, { message: m1 });
  const ca = A.card ? await confirm('alex.r', A.card) : null;
  ok('(setup) card A confirmed: one deadline', ca && ca.body.card.status === 'done' && (await rows(W1)).length === 1, ca && ca.body);
  // B is made with A's deadline on the tab (its card warns of it), so its
  // confirm posts beside it.
  const B = await propose('alex.r', 'propose_deadline', { division: 'turf', message: W1 }, { message: m1 });
  // B's first attempt began ten minutes ago and stopped before it posted; A's post is five minutes old.
  await firstAttempt(B.card.id, 10); await interrupted(B.card.id); await since(B.card.id, 10);
  await q("UPDATE deadlines SET created_at = NOW() - INTERVAL '5 minutes' WHERE company_code = $1 AND message = $2", [CO, W1]);
  const cb = await confirm('alex.r', B.card);
  const now1 = await rows(W1);
  const aId = String(((await itemOf(A.card.id)).after || {}).id);
  const bId = String(((await itemOf(B.card.id)).after || {}).id);
  ok('B confirmed again posts its own deadline (A\'s is A\'s): two now, B\'s a new one', cb.statusCode === 200 && cb.body.card.status === 'done' && now1.length === 2
    && bId !== aId && now1.some(r => String(r.id) === bId), [cb.body.card && cb.body.card.result, now1, aId, bId]);
  const ub = await undo('alex.r', B.card);
  const ubItem = ub.body.card ? await itemOf(ub.body.card.id) : null;
  ok('  and B\'s Undo deletes B\'s deadline, never A\'s', ub.statusCode === 200 && ubItem && String(ubItem.record_id) === bId, [ub.body, ubItem && ubItem.record_id, bId]);
  if (ub.body.card) await cancel('alex.r', ub.body.card);

  section('Deadlines: Confirm again never claims one the page posted before this card was first confirmed');
  const W2 = 'Gate hardware to the owner';
  const m2 = `add a deadline on the turf home tab: ${W2}`;
  const pg = await dlApi('POST', '/api/deadlines?division=turf', { message: W2, deadline_date: null, project_name: '' }, 'alex.r');
  ok('(setup) the same words posted on the page', pg.statusCode === 201, pg.body);
  // The card is made with the page's on the tab (it warns of it).
  const F = await propose('alex.r', 'propose_deadline', { division: 'turf', message: W2 }, { message: m2 });
  await q("UPDATE deadlines SET created_at = NOW() - INTERVAL '5 minutes' WHERE company_code = $1 AND message = $2", [CO, W2]);
  await firstAttempt(F.card.id, 2); await interrupted(F.card.id); await since(F.card.id, 10);
  const cf = await confirm('alex.r', F.card);
  ok('the card confirmed again posts its own (the page\'s was there before its first attempt)', cf.statusCode === 200 && cf.body.card.status === 'done'
    && (await rows(W2)).length === 2 && String(((await itemOf(F.card.id)).after || {}).id) !== String(pg.body.deadline.id), [cf.body.card && cf.body.card.result, await rows(W2)]);

  section('Deadlines: Confirm again after an attempt that did post: done, posted once');
  const W3 = 'Bleacher anchors to the owner';
  const G = await propose('alex.r', 'propose_deadline', { division: 'turf', message: W3 }, { message: `add a deadline on the turf home tab: ${W3}` });
  await firstAttempt(G.card.id, 3);
  // The attempt's own POST landed, and then it stopped before saying so.
  const own = await dlApi('POST', '/api/deadlines?division=turf', { message: W3, deadline_date: null, project_name: '' }, 'alex.r');
  await q("UPDATE deadlines SET created_at = NOW() - INTERVAL '2 minutes' WHERE company_code = $1 AND message = $2", [CO, W3]);
  await interrupted(G.card.id); await since(G.card.id, 10);
  const cg = await confirm('alex.r', G.card);
  ok('done, saying it was posted, and still one deadline: the one the attempt posted', cg.statusCode === 200 && cg.body.card.status === 'done'
    && /Posted the deadline "Bleacher anchors to the owner"/.test(cg.body.card.result.message) && (await rows(W3)).length === 1
    && String(((await itemOf(G.card.id)).after || {}).id) === String(own.body.deadline.id), [cg.body.card && cg.body.card.result, await rows(W3)]);
}

async function fixChoices() {
  section('Documents: two files that read alike (phone photos are all "image.jpg")');
  await addDoc('d-img1', 'image.jpg', { project: 'nf1', by: 'alex.r', folder: FOLDER.Photos, type: 'image/jpeg' });
  await addDoc('d-img2', 'image.jpg', { project: 'nf1', by: 'alex.r', folder: FOLDER.Photos, type: 'image/jpeg' });
  const msg = `delete the image.jpg file on ${NF1}`;
  const r1 = await propose('alex.r', 'propose_document_delete', { job: NF1, file: 'image.jpg' }, { message: msg });
  const ch = (r1.card && r1.card.needs && r1.card.needs.choices) || [];
  ok('turn 1: asked which, with two choices that can be told apart', r1.card && r1.card.status === 'needs' && ch.length === 2
    && new Set(ch.map(c => c.value)).size === 2 && new Set(ch.map(c => c.label)).size === 2, r1.error || ch);
  if (ch.length !== 2) return;
  const pick = ch.find(c => /d-img2/.test(c.value)) || ch[1];
  ok('  turn 2 (the second pressed): the delete tool is offered for the answer', (await nextTurnTools('alex.r', r1.thread, pick.value)).includes('propose_document_delete'));
  const r2 = await propose('alex.r', 'propose_document_delete', { job: NF1, file: pick.value }, { message: pick.value, thread: r1.thread });
  ok('  and the answer makes the card, for that one file', r2.card && r2.card.status === 'proposed' && String((await itemOf(r2.card.id)).record_id) === 'd-img2',
    r2.error || (r2.card && { status: r2.card.status, needs: r2.card.needs }));
  if (r2.card) await cancel('alex.r', r2.card);
  const r3 = await propose('alex.r', 'propose_document_delete', { job: NF1, file: pick.value.replace(/\s#\S+$/, '') }, { message: pick.value, thread: r1.thread });
  ok('  the choice passed on without its id: the same file, from the user\'s own answer', r3.card && r3.card.status === 'proposed' && String((await itemOf(r3.card.id)).record_id) === 'd-img2',
    r3.error || (r3.card && { status: r3.card.status, needs: r3.card.needs }));
  if (r3.card) await cancel('alex.r', r3.card);
  const r4 = await propose('alex.r', 'propose_document_delete', { job: NF1, file: 'image.jpg #d-img1' }, { message: `delete the image.jpg file on ${NF1} please`, thread: r1.thread });
  ok('  an id the user never sent picks nothing: asked again', !(r4.card && r4.card.status === 'proposed'), r4.card && r4.card.status);
  if (r4.card) await cancel('alex.r', r4.card);
  await q("UPDATE project_documents SET uploaded_by = 'sam.t' WHERE id = 'd-img1'");
  const r5 = await propose('alex.r', 'propose_document_delete', { job: NF1, file: 'image.jpg' }, { message: msg });
  const ch5 = (r5.card && r5.card.needs && r5.card.needs.choices) || [];
  const p5 = ch5.find(c => /sam\.t/.test(c.label));
  ok('two uploaders: the choices say who uploaded each, with no id', ch5.length === 2 && p5 && ch5.every(c => !/#d-img/.test(c.value)), ch5);
  const r6 = p5 ? await propose('alex.r', 'propose_document_delete', { job: NF1, file: p5.value }, { message: p5.value, thread: r5.thread }) : null;
  ok('  and the answer makes the card for sam.t\'s', r6 && r6.card && r6.card.status === 'proposed' && String((await itemOf(r6.card.id)).record_id) === 'd-img1', r6 && (r6.error || r6.card));
  if (r6 && r6.card) await cancel('alex.r', r6.card);

  section('Deadlines: two that read alike (the create card allows a near copy)');
  for (let i = 0; i < 2; i++) await dlApi('POST', '/api/deadlines?division=turf', { message: 'Riverside sod delivery', deadline_date: '2027-01-20', project_name: RV }, 'alex.r');
  const two = (await deadlinesNow('turf')).filter(d => d.message === 'Riverside sod delivery').map(d => String(d.id));
  const d1 = await propose('alex.r', 'propose_deadline_delete', { division: 'turf', deadline: 'Riverside sod delivery' }, { message: 'delete the Riverside sod delivery deadline on the turf home tab' });
  const dch = (d1.card && d1.card.needs && d1.card.needs.choices) || [];
  ok('turn 1: asked which, two choices that can be told apart', d1.card && d1.card.status === 'needs' && dch.length === 2 && new Set(dch.map(c => c.value)).size === 2, d1.error || dch);
  if (dch.length === 2) {
    const want = two[1];
    const dp = dch.find(c => c.value.endsWith(`#${want}`)) || dch[1];
    ok('  turn 2: the delete tool is offered for the answer', (await nextTurnTools('alex.r', d1.thread, dp.value)).includes('propose_deadline_delete'));
    const d2 = await propose('alex.r', 'propose_deadline_delete', { division: 'turf', deadline: dp.value }, { message: dp.value, thread: d1.thread });
    ok('  and the answer makes the card, for that one deadline', d2.card && d2.card.status === 'proposed' && String((await itemOf(d2.card.id)).record_id) === want,
      d2.error || (d2.card && { status: d2.card.status, needs: d2.card.needs }));
    if (d2.card) await cancel('alex.r', d2.card);
  }

  section('Deadlines: a delete naming a job keeps to that job');
  await dlApi('POST', '/api/deadlines?division=turf', { message: 'Seed order due', deadline_date: '2027-02-02', project_name: RV }, 'alex.r');
  const wj = await propose('alex.r', 'propose_deadline_delete', { division: 'turf', deadline: 'Seed order due', job: NF1 },
    { message: `delete the Seed order due deadline for ${NF1} on the turf home tab` });
  ok(`${NF1} has no deadline: no card for ${RV}'s, and it says so`, !wj.card && /No deadline for Northfield Park – Field 1 is on the Turf Management Home tab/.test(wj.error || ''),
    wj.error || (wj.card && { status: wj.card.status, job: blockRow(wj.card, 'job') }));
  await dlApi('POST', '/api/deadlines?division=turf', { message: 'Field 1 goal posts', deadline_date: '2027-02-09', project_name: NF1 }, 'alex.r');
  const wj2 = await propose('alex.r', 'propose_deadline_delete', { division: 'turf', deadline: 'Seed order due', job: NF1 },
    { message: `delete the Seed order due deadline for ${NF1} on the turf home tab` });
  const wch = (wj2.card && wj2.card.needs && wj2.card.needs.choices) || [];
  ok(`  ${NF1} has another: asked, offering only ${NF1}'s`, wj2.card && wj2.card.status === 'needs' && wch.length === 1 && /Field 1 goal posts/.test(wch[0].label), wj2.error || wch);
  if (wj2.card) await cancel('alex.r', wj2.card);
}

async function fixTypedAndNamed() {
  section('Red cards: a name with an en dash or a curly quote, typed from a keyboard');
  const src = require('fs').readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  const pick = re => (src.match(re) || [])[0];
  const widget = new Function(`${[pick(/function str\(v\)[^\n]*/), pick(/function normTyped\(s\)[^\n]*/), pick(/function typedWant\(c\)[^\n]*/), pick(/function typedOk\(c, typed\)[^\n]*/)].join('\n')}\n; return { typedOk };`)();
  await addDoc('d-dash', 'Survey \u2013 Rev B.pdf', { project: 'nf1', by: 'alex.r', folder: FOLDER.Submittals });
  const r = await propose('alex.r', 'propose_document_delete', { job: NF1, file: 'Survey \u2013 Rev B.pdf' }, { message: `delete the Survey \u2013 Rev B.pdf file on ${NF1}` });
  ok('the card asks for the name as a keyboard types it', r.card && r.card.confirm && r.card.confirm.typed === 'Survey - Rev B.pdf' && /^Type \u201cSurvey - Rev B\.pdf\u201d to delete$/.test(r.card.confirm.prompt)
    && blockRow(r.card, 'file').after === 'Survey \u2013 Rev B.pdf', r.error || (r.card && r.card.confirm));
  if (r.card) {
    ok('  the console (mathis.js) enables Delete for it typed with a hyphen, and not for the name without its extension',
      widget.typedOk(r.card, 'survey - rev b.pdf') && !widget.typedOk(r.card, 'Survey - Rev B'));
    const short = await confirm('alex.r', r.card, { confirmText: 'Survey - Rev B' });
    ok('  the server agrees: without its extension, refused', short.statusCode === 400 && !(await docRow('d-dash')).deleted_at, short.body);
    const c = await confirm('alex.r', r.card, { confirmText: 'Survey - Rev B.pdf' });
    ok('  typed with a hyphen: to the trash', c.statusCode === 200 && c.body.card.status === 'done' && (await docRow('d-dash')).deleted_at, c.body);
  }
  await dlApi('POST', '/api/deadlines?division=turf', { message: 'Owner\u2019s walk \u2013 Field 1', deadline_date: null, project_name: '' }, 'alex.r');
  const dd = await propose('alex.r', 'propose_deadline_delete', { division: 'turf', deadline: 'Owner\u2019s walk \u2013 Field 1' }, { message: 'delete the Owner\u2019s walk \u2013 Field 1 deadline on the turf home tab' });
  ok('a deadline\'s words: asked as a keyboard types them', dd.card && dd.card.confirm && dd.card.confirm.typed === "Owner's walk - Field 1", dd.error || (dd.card && dd.card.confirm));
  if (dd.card) {
    ok('  the console enables Delete for them', widget.typedOk(dd.card, "owner's walk - field 1"));
    const c = await confirm('alex.r', dd.card, { confirmText: "Owner's walk - Field 1" });
    ok('  and the server deletes it', c.statusCode === 200 && c.body.card.status === 'done' && !(await deadlinesNow('turf')).some(x => /Owner.s walk/.test(x.message)), c.body);
  }

  section('Documents: a file named nowhere (an attachment\'s name) offers no other file in its place');
  const g = await propose('alex.r', 'propose_document_po_link', { division: 'turf', file: 'Receipt 1187.pdf', link_po: 'PO-0042' }, { message: 'link Receipt 1187.pdf to PO-0042 in turf' });
  ok('no card and no question: it says no such file is in Documents', !g.card && /No file named "Receipt 1187\.pdf" is in Turf Management Documents/.test(g.error || ''),
    g.error || (g.card && { status: g.card.status, choices: g.card.needs && g.card.needs.choices }));
  const n = await propose('alex.r', 'propose_document_po_link', { job: NF1, file: 'Turf Spec Sheet Rev C', link_po: 'PO-0042' }, { message: `link the Turf Spec Sheet Rev C file on ${NF1} to PO-0042` });
  const nc = (n.card && n.card.needs && n.card.needs.choices) || [];
  ok('  a near name: asked, offering only the files that share its words', n.card && n.card.status === 'needs' && nc.length === 1 && /^Turf Spec Sheet\.pdf/.test(nc[0].label), n.error || nc);
  if (n.card) await cancel('alex.r', n.card);

  section('Documents: a General / Non-Job file linked to an order goes under Unassigned POs, as the card says');
  const e = await propose('alex.r', 'propose_document_po_link', { division: 'turf', job: 'General', file: 'Shop Safety Plan', link_po: 'PO-0050' },
    { message: 'link the Shop Safety Plan file in the turf General documents to PO-0050' });
  ok('the card names Unassigned POs', e.card && /order's own folder under Unassigned POs \(PO PO-0050\)/.test(sectionText(e.card, 'stays')), e.error || (e.card && e.card.sections));
  const ec = e.card ? await confirm('alex.r', e.card) : null;
  const l = await listingOf(null);
  const doc = (l.documents || []).find(d => d.id === 'd-gen') || {};
  const byId = new Map((l.folders || []).map(f => [f.id, f]));
  const paths = (doc.folder_ids || []).map(id => { const nm = []; let f = byId.get(id); while (f) { nm.unshift(f.name); f = f.parent_id ? byId.get(f.parent_id) : null; } return nm.join(' › '); });
  ok('  and that is where it went', ec && ec.body.card.status === 'done' && paths.includes('Unassigned POs › PO PO-0050'), [ec && ec.body.card.status, paths]);
}

// ── T1: every tool, table-driven ─────────────────────────────────────────────
// Each tool proposed at each tier that may not use it gives no card (another
// level 2's upload included: a file is its uploader's below level 3); and each
// tool's card, its grant taken away before the confirm, is refused with
// nothing written. Records of its own, so no earlier section decides it.
async function t1Pass() {
  section('T1 (every tool): each tier that may not use it gets no card');
  await addDoc('d-t1-note', 'T1 Note.pdf', { project: 'nf1', by: 'jordan.m', folder: FOLDER.Submittals });
  await addDoc('d-t1-trash', 'T1 Trash.pdf', { project: 'nf1', by: 'jordan.m', folder: FOLDER.Submittals });
  await dlApi('POST', '/api/deadlines?division=paving', { message: 'T1 curb walk', deadline_date: '2027-02-03', project_name: HC }, 'jordan.m');
  const T1_HOURS = Number((await hoursNow()).hours_per_day) === 7 ? 6 : 7;
  const L1 = { turf: 'level1', paving: 'level1', kiewit: 'level2' };
  const T1 = [
    { tool: 'propose_document_po_link', input: { job: NF1, file: 'T1 Note', link_po: 'PO-0042' }, message: `link the T1 Note file on ${NF1} to PO-0042`,
      by: 'jordan.m', no: [['lee.k', 'level 1'], ['pat.s', 'sales'], ['kim.k', 'a login without Turf'], ['casey.b', 'another level 2 (not the uploader)']], demote: L1 },
    { tool: 'propose_document_delete', input: { job: NF1, file: 'T1 Trash' }, message: `delete the T1 Trash file on ${NF1}`,
      by: 'jordan.m', no: [['lee.k', 'level 1'], ['pat.s', 'sales'], ['kim.k', 'a login without Turf'], ['casey.b', 'another level 2 (not the uploader)']], demote: L1 },
    { tool: 'propose_document_folder', input: { job: NF1, name: 'T1 Folder' }, message: `make a folder called T1 Folder in the ${NF1} documents`,
      by: 'jordan.m', no: [['lee.k', 'level 1'], ['pat.s', 'sales'], ['kim.k', 'a login without Turf']], demote: L1 },
    { tool: 'propose_deadline', input: { division: 'paving', message: `${HC} T1 survey`, date: '1/22', job: HC },
      message: `add a deadline on the paving home tab for the ${HC} T1 survey on 1/22`,
      by: 'jordan.m', no: [['lee.k', 'Paving level 1'], ['pat.s', 'Paving sales'], ['kim.k', 'a login without Paving']], demote: L1 },
    { tool: 'propose_deadline_delete', input: { division: 'paving', deadline: 'T1 curb walk' }, message: 'delete the T1 curb walk deadline on the paving home tab',
      by: 'pave.a', no: [['jordan.m', 'Paving level 2 (who posted it)'], ['sam.t', 'Paving level 3'], ['turf.a', 'a Turf admin who is Paving level 3'],
        ['lee.k', 'Paving level 1'], ['pat.s', 'Paving sales'], ['kim.k', 'a login without Paving']], demote: { paving: 'level3', turf: 'level3' } },
    { tool: 'propose_hours_per_work_day', input: { hours_per_day: T1_HOURS }, message: `set hours a work day to ${T1_HOURS}`,
      by: 'alex.r', no: [['pave.a', 'a Paving admin'], ['sam.t', 'level 3'], ['jordan.m', 'level 2'], ['lee.k', 'level 1'], ['pat.s', 'sales'],
        ['turf.a', 'a company admin who does not open Executive']], demote: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  ];
  const writes = async () => flat([await q('SELECT * FROM project_documents WHERE company_code = $1 ORDER BY id', [CO]),
    await q('SELECT document_id, link_type, target_id FROM document_links WHERE company_code = $1 ORDER BY 1, 2, 3', [CO]),
    ((await listingOf('nf1', 'alex.r')).folders || []).map(f => [f.id, f.name, f.parent_id || null]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    (await deadlinesNow('turf')).concat(await deadlinesNow('paving')).map(d => [d.id, d.message, d.deadline_date]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    await hoursNow()]);
  for (const t of T1) {
    for (const [user, who] of t.no) {
      const r = await propose(user, t.tool, t.input, { message: t.message });
      // The refusal is the page's rule, not a request the tool cannot read.
      ok(`${t.tool}: ${who}: no card`, !(r.card && r.card.status === 'proposed') && r.error && !/not in the right shape/.test(r.error), r.error || (r.card && r.card.status));
      if (r.card) await cancel(user, r.card);
    }
  }
  section('T1 (every tool): the grant taken away before the confirm: refused, nothing written');
  for (const t of T1) {
    const p = await propose(t.by, t.tool, t.input, { message: t.message });
    if (!(p.card && p.card.status === 'proposed')) { ok(`${t.tool}: (setup) a card for ${t.by}`, false, p.error || (p.card && p.card.status)); continue; }
    const before = await writes();
    await setRoles(t.by, t.demote);
    const c = await confirm(t.by, p.card, p.card.confirm && p.card.confirm.typed ? { confirmText: p.card.confirm.typed } : null);
    ok(`${t.tool}: ${t.by} moved down before the confirm: refused, nothing written`, c.statusCode === 403 && c.body.card && c.body.card.status === 'refused'
      && (await writes()) === before, [c.statusCode, c.body && (c.body.error || (c.body.card && c.body.card.status)), (await writes()) === before]);
    await setRoles(t.by, PEOPLE[t.by].roles);
  }
}

(async () => {
  try {
    await setUp();
    await seed();
    await docEdit();
    await docDetach();
    await docDelete();
    await docFolder();
    await deadlineCreate();
    await deadlineDelete();
    await hours();
    await chat();
    await fixOrdersGone();
    await fixFolders();
    await fixDeadlineRetry();
    await fixChoices();
    await fixTypedAndNamed();
    await t1Pass();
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
