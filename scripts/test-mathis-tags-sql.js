#!/usr/bin/env node
'use strict';
/**
 * docs8 E: tagging people on a file in the Mathis library (tag.add), taking
 * tags off (tag.remove), and the "Shared with me" list, against a real
 * Postgres. A tag is a pointer, never a grant.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-tags-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis-actions.js
 * (confirm, cancel, undo), api/ai/mathis-library.js (the Library drawer's
 * routes) and api/ai/mathis.js with a stand-in model. The real database
 * driver runs over a bridge to this Postgres, so a transaction is a real one.
 * Nothing reaches the network or a model.
 *
 * Covers T1-T9 for tag.add and tag.remove, T(E)1-T(E)8 (the statement count
 * is pinned in scripts/test-mathis-library.js), the reader shape, Opened /
 * Not yet, the check at Confirm, old consoles, the done card's records, the
 * intent probes and the counts. The deliberate breaks were run by hand:
 *   the reader shape: mathis-tags.js readerOf as bare auth.accessFromRow (no
 *     userId or companyCode): no one can be tagged, so nothing lists;
 *   T(E)3: opensFor without madeSeen: the Turf level 2 is tagged on the
 *     labor table;
 *   T(E)2: the non-manager's done card with the stored names: it differs;
 *   T(E)7: the card ignoring the chat's "a plan was read on this turn": the
 *     amount stays in the note;
 *   the gate reading one-word names only: the crew-name probes fail;
 *   the Text view marking seen on every page: the later-page check fails.
 * At 063747be (before tags) every check of a new behavior fails.
 *
 * Every name, figure and file here is made up (companies TAGTEST and
 * TAGTEST2, logins tg.*).
 */

const path   = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-tags-secret';
process.env.DATABASE_URL = 'postgresql://stub:stub@stub.invalid/neondb';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.CRON_SECRET = 'sweep-secret';
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';
delete process.env.S3_MAX_UPLOAD_BYTES;
delete process.env.VERCEL_ENV;

const pool = new Pool({ connectionString: URL_, max: 12 });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

// The real driver over a bridge to Postgres (scripts/test-mathis-save-sql.js's).
const realNeon = require('@neondatabase/serverless');
realNeon.neonConfig.fetchFunction = async (url, init) => {
  const batch = JSON.parse(init.body);
  const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true,
    fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  const raw = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  if (Array.isArray(batch.queries)) {
    const tx = await pool.connect();
    let out, st = 200;
    try {
      await tx.query('BEGIN');
      const results = [];
      for (const x of batch.queries) results.push(shape(await tx.query(Object.assign({ text: x.query, values: x.params }, raw))));
      await tx.query('COMMIT');
      out = JSON.stringify({ results });
    } catch (e) {
      await tx.query('ROLLBACK').catch(() => {});
      st = 400; out = JSON.stringify({ message: e.message, code: e.code });
    } finally { tx.release(); }
    return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
  }
  let body, status = 200;
  try { body = JSON.stringify(shape(await pool.query(Object.assign({ text: batch.query, values: batch.params }, raw)))); }
  catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
};
const sql = realNeon.neon(process.env.DATABASE_URL);

// No object storage is reached: every library part here is in the database.
global.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => '', arrayBuffer: async () => Buffer.alloc(0) });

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

const jwt        = require('jsonwebtoken');
const auth       = require(root('api/lib/auth.js'));
const mctx       = require(root('api/lib/mathis-context.js'));
const actions    = require(root('api/lib/mathis-actions'));
const execute    = require(root('api/lib/mathis-actions/execute.js'));
const intent     = require(root('api/lib/mathis-actions/intent.js'));
const lib        = require(root('api/lib/mathis-library.js'));
const tools      = require(root('api/lib/mathis-tools.js'));
const files      = require(root('api/lib/mathis-actions/files.js'));
const actHandler = require(root('api/ai/mathis-actions.js'));
const askHandler = require(root('api/ai/mathis.js'));
const libHandler = require(root('api/ai/mathis-library.js'));
let T = null, K = null, loadError = null;
try {
  T = require(root('api/lib/mathis-tags.js'));
  K = require(root('api/lib/mathis-actions/kinds/tags.js'));
} catch (e) { loadError = e; }

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else   { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const section = t => console.log('\n' + t);
const flat = o => JSON.stringify(o);
const quiet = async fn => {
  const saved = [console.error, console.info, console.warn];
  console.error = console.info = console.warn = () => {};
  try { return await fn(); } finally { [console.error, console.info, console.warn] = saved; }
};

const CO = 'TAGTEST';
const CO2 = 'TAGTEST2';
const TOKENS = {};
const IDS = {};
const ROLES = {};
const TODAY = '2026-12-23';
const TAG_CAPS = ['files', 'multi', 'places', 'make', 'tags'];
const OLD_CAPS = ['files', 'multi', 'places', 'make'];
const CONSOLE = ['query', 'library', 'open', 'action', 'files', 'multi', 'places', 'make'];
const TAG_CONSOLE = CONSOLE.concat(['tags']);
const ONLY = 'Only people who can already open it will see it.';
const NO_SUCH = 'No such person in your company.';

// Made-up logins, one per rule.
const PEOPLE = {
  'tg.owner':  { roles: { paving: 'level3', turf: 'level3' } },   // owns the Paving files (manages them)
  'tg.l3':     { roles: { paving: 'level3' } },                   // can open "Paving, level 3 and admins only"
  'tg.l3x':    { roles: { paving: 'level3' } },                   // demoted before Confirm
  'tg.l3y':    { roles: { paving: 'level3' } },                   // access changed before Confirm (still opens)
  'tg.l2':     { roles: { paving: 'level2' } },                   // cannot open it
  'tg.pv1':    { roles: { paving: 'level1' } },                   // never tagged (T(E)8)
  'tg.t3':     { roles: { turf: 'level3' } },                     // owns the Turf files
  'tg.t2':     { roles: { turf: 'level2' } },                     // reads the Turf files, manages none
  'tg.t1':     { roles: { turf: 'level1' } },
  'tg.t1b':    { roles: { turf: 'level1' } },
  'tg.t1c':    { roles: { turf: 'level1' } },
  'tg.sales':  { roles: { turf: 'sales' } },
  'tg.field':  { roles: { timesheet: 'level1' } },                // field-only: no Mathis library
  'tg.demote': { roles: { paving: 'level3' } },                   // demoted after being tagged (T(E)4)
  'tg.many':   { roles: { turf: 'level3' } },                     // the hour's limit
  'tg.gone':   { roles: { paving: 'level3' } },                   // a login deleted
  'tg.left':   { roles: { paving: 'level3' } },                   // a tagger deleted
  'tg.padmin': { roles: { paving: 'admin' } },                    // puts a Paving file back from the trash
  'tg.away':   { co: CO2, roles: { paving: 'level3' } },          // another company
};
// Sixteen more who can open "Paving, level 3 and admins only": one card that tags them all, undone at once.
const SIXTEEN = Array.from({ length: 16 }, (_, i) => `tg.p${String(i + 1).padStart(2, '0')}`);
for (const u of SIXTEEN) PEOPLE[u] = { roles: { paving: 'level3' } };

function token(username) {
  const p = PEOPLE[username];
  return jwt.sign({ userId: IDS[username], username, name: username, companyCode: p.co || CO, role: p.role || 'level1',
    divisionRoles: ROLES[username], isPlatformAdmin: false }, process.env.JWT_SECRET);
}
/** A login moved to other roles in the database only: its sign-in is the same (every request reads the account now). */
async function setRolesNow(username, roles) {
  ROLES[username] = roles;
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[username]]);
}

async function cleanUp() {
  for (const co of [CO, CO2]) {
    await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
    await q('DELETE FROM mathis_library_tags WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_tag_changes WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [co]);
    await q('DELETE FROM mathis_action_log WHERE company_code = $1', [co]);
    await q('DELETE FROM mathis_actions WHERE company_code = $1', [co]);
    await q('DELETE FROM mathis_made_drafts WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [co]);
    await q('DELETE FROM mathis_threads WHERE company_code = $1', [co]);
    await q('DELETE FROM mathis_usage WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_gaps WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [co]);
    await q('UPDATE mathis_library_folders SET parent_id = NULL WHERE company_code = $1', [co]);
    await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [co]);
    await q('DELETE FROM employees WHERE company_code = $1', [co]);
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Tag Test Co', '{turf,paving,kiewit,purchase_orders,timesheet}')", [CO]);
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Tag Test Two', '{turf,paving}')", [CO2]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, p.co || CO, p.role || 'level1', JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    ROLES[username] = p.roles;
    TOKENS[username] = token(username);
  }
  // A crew name an admin linked to a login (Manage Users), on the Turf crew list.
  await q("INSERT INTO employees (company_code, name, active) VALUES ($1, 'Sample Person', TRUE)", [CO]);
  await q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:fct_login_links`, JSON.stringify({ links: { 'tg.t1b': { person: 'Sample Person' } } })]);
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, redirect(c, u) { this.statusCode = c; this.location = u; return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, as, extra) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: Object.assign(as ? { authorization: 'Bearer ' + TOKENS[as] } : {}, { 'x-fct-page-rev': '99' }, extra || {}) };
  await h(req, res);
  return res;
}
const act = (body, as, caps) => call(actHandler, 'POST', '/api/ai/mathis-actions', Object.assign({ caps: caps || TAG_CAPS }, body), as);
const drawer = (method, url, body, as) => call(libHandler, method, url, body, as);
async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `turn-tg-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = o.openNeeds === undefined
    ? await actions.store.openNeeds(sql, { companyCode: CO, userId: IDS[user], threadId: thread }) : o.openNeeds;
  const out = await actions.propose({
    sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: o.attachments || [], openNeeds, seenLibraryIds: o.seen || [],
    multi: true, places: true, caps: o.caps || ['files', 'multi', 'po-file'], planTurn: o.planTurn === true,
  }, tool, input);
  return Object.assign(out, { thread });
}
const att = d => ({ id: d.id, title: d.title || 'file', text: '' });
/** "tag <people> on it" with the file attached: the model's call as the words say it. */
const tagIt = (user, d, people, o = {}) => propose(user, 'propose_tag_people', Object.assign({ file: { attached: 1 }, people }, o.note != null ? { note: o.note } : {}),
  Object.assign({ message: o.message || `tag ${people.join(' and ')} on it`, attachments: [att(d)] }, o));
const untagIt = (user, d, input, o = {}) => propose(user, 'propose_untag', Object.assign({ file: { attached: 1 } }, input),
  Object.assign({ attachments: [att(d)] }, o));
// With no card (the code before this change has no such tool), each answers nothing, so its checks fail and the run goes on.
const NONE = { statusCode: 0, body: {} };
const confirm = (user, p, caps) => (p && p.card ? act({ op: 'confirm', id: p.card.id, thread: p.thread }, user, caps) : Promise.resolve(NONE));
const cancel = (user, p, caps) => (p && p.card ? act({ op: 'cancel', id: p.card.id, thread: p.thread }, user, caps) : Promise.resolve(NONE));
const undo = (user, p, caps) => (p && p.card ? act({ op: 'undo', id: p.card.id, thread: p.thread, today: TODAY }, user, caps) : Promise.resolve(NONE));
const asCard = (r, p) => (r && r.body && r.body.card ? { card: r.body.card, thread: p.thread } : null);
async function actionRow(id) { return (await q('SELECT * FROM mathis_actions WHERE id = $1', [id]))[0]; }
async function itemRows(id) { return q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [id]); }
async function logOf(id) { return q('SELECT event, seq, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function tagRows(docId) { return q('SELECT * FROM mathis_library_tags WHERE doc_id = $1 ORDER BY id', [docId]).catch(() => []); }
async function liveFor(docId) { return (await tagRows(docId)).filter(r => r.removed_at == null); }
const liveUser = async (docId, user) => (await liveFor(docId)).filter(r => Number(r.user_id) === IDS[user]);
const rowKeys = card => (card.blocks || []).flatMap(b => b.rows || []);
const rowOf = (card, key) => rowKeys(card).find(r => r.key === key) || {};
const sectionOf = (card, key) => ((card.sections || []).find(s => s.key === key) || { items: [] }).items;
const resultOf = r => (r && r.body && r.body.card && r.body.card.result) || {};
const shared = async user => (await drawer('GET', '/api/ai/mathis-library?tagged=1', null, user)).body || {};
const sharedIds = async user => ((await shared(user)).tagged || []).map(x => x.id);
const unseenOf = async user => {
  const r = await drawer('GET', '/api/ai/mathis-library?tagged=count', null, user);
  return r.statusCode === 200 && r.body ? r.body.unseen : null;
};
/** Every tag change so far, an hour and more ago (the hour's limit is its own check). */
async function age() {
  await q("UPDATE mathis_library_tags SET created_at = created_at - interval '2 hours', removed_at = removed_at - interval '2 hours' WHERE company_code = $1", [CO]).catch(() => {});
  await q("UPDATE mathis_tag_changes SET created_at = created_at - interval '2 hours' WHERE company_code = $1", [CO]).catch(() => {});
  await q("UPDATE mathis_action_log SET created_at = created_at - interval '2 hours' WHERE company_code = $1", [CO]);
}

/** mathis.js's announce and listOf, lifted and run on a done card with a stand-in BroadcastChannel: what it posts. */
function announced(card) {
  const { fnSource } = require(root('scripts/lib/fn-source.js'));
  const src = require('fs').readFileSync(root('mathis.js'), 'utf8');
  const posted = [];
  const sandbox = { card, recordsChannel: null,
    BroadcastChannel: function BroadcastChannel(name) { this.postMessage = m => posted.push([name, JSON.parse(JSON.stringify(m))]); } };
  try { require('vm').runInNewContext(`${fnSource(src, 'listOf')}\n${fnSource(src, 'announce')}\nannounce(card);`, sandbox); }
  catch (e) { return [String(e.message)]; }
  return posted;
}

// ── Library files (invented, round data) ────────────────────────────────────
const PDF = text => Buffer.from(`%PDF-1.4\n% ${text}\n${'0'.repeat(300)}\n%%EOF\n`);
const LABOR_KEYS = [{ key: 'q:daily_entries:turf:full', detail: { fields: ['employee', 'rate'] } }, { key: 'n:turf' }];
async function libDoc(owner, o) {
  const bytes = o.bytes || PDF(o.filename);
  const ext = (/\.([a-z]+)$/i.exec(o.filename) || [])[1] || 'pdf';
  const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
                       content_type, kind, size_bytes, sha256, part_count, status, made_from_tier, text_chars, folder_id, made_keys)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14, $15, $16, $17::jsonb) RETURNING id`,
  [CO, IDS[owner], owner, o.visibility || 'private', o.division || null, o.minLevel || 'basic', o.title || o.filename, o.filename,
    ext === 'csv' ? 'text/csv' : 'application/pdf', ext === 'csv' ? 'csv' : 'pdf', bytes.length,
    crypto.createHash('sha256').update(bytes).digest('hex'), o.status || 'ready', o.madeFromTier || null,
    o.text ? o.text.length : 0, o.folderId || null, o.madeKeys ? JSON.stringify(o.madeKeys) : null]);
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, bytes]);
  if (o.text) await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, CO, o.text]);
  return { id, bytes, title: o.title || o.filename };
}
const paving3 = (title, o = {}) => libDoc(o.owner || 'tg.owner', Object.assign({ filename: `${title}.pdf`, title, visibility: 'division', division: 'paving', minLevel: 'full',
  text: `${title} sample text.` }, o));
const turf1 = (title, o = {}) => libDoc(o.owner || 'tg.t3', Object.assign({ filename: `${title}.pdf`, title, visibility: 'division', division: 'turf', minLevel: 'basic',
  text: `${title} sample text.` }, o));
/** A tag row put down by hand (a fixture: what the cards would have stored). */
async function plantTag(docId, user, by, o = {}) {
  const r = await q(`INSERT INTO mathis_library_tags (company_code, doc_id, user_id, tagged_by, tagged_by_name, note, removed_at, removed_by)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
  [CO, docId, IDS[user], IDS[by], by, o.note || null, o.removed ? new Date() : null, o.removed ? IDS[by] : null]);
  return Number(r[0].id);
}

// ── The suites ──────────────────────────────────────────────────────────────

async function guardBefore(ctx) {
  section('T(E)8, T9: the library listing and search for a login nobody tagged answer exactly as before (a guard: it passes before this change too)');
  ctx.pv = await libDoc('tg.pv1', { filename: 'Own Notes.pdf', title: 'Own Notes', text: 'Own notes sample.' });
  const az = await authzOf('tg.pv1');
  const direct = await lib.listing(sql, az);
  const r = await drawer('GET', '/api/ai/mathis-library', null, 'tg.pv1');
  ok('the listing route answers the library\'s own listing, with no new field', r.statusCode === 200 && flat(r.body) === flat(direct) && !('tagged' in r.body),
    [r.statusCode, Object.keys(r.body || {})]);
  const s = await drawer('GET', '/api/ai/mathis-library?q=Own', null, 'tg.pv1');
  ok('  and a name search finds its own file as before', s.statusCode === 200 && flat(s.body).includes('Own Notes'), [s.statusCode, s.body]);
}

async function guards() {
  section('T7, T8: the tools, their claim, and who is offered them');
  if (!T || !K) { ok('api/lib/mathis-tags.js and kinds/tags.js load', false, loadError && loadError.message); return; }
  const registry = actions.registry;
  ok('the registry has propose_tag_people (tag.add) and propose_untag (tag.remove)', registry.BY_NAME.get('propose_tag_people') && registry.BY_NAME.get('propose_untag')
    && registry.BY_NAME.get('propose_tag_people').kind === 'tag.add' && registry.BY_NAME.get('propose_untag').kind === 'tag.remove');
  const names = list => (list || []).map(t => t.name);
  const az = await authzOf('tg.t3');
  const families = [...new Set(require(root('api/lib/mathis-actions/kinds')).TOOLS.map(t => t.family).filter(Boolean))];
  const every = { del: true, families, delFamilies: families, want: new Set(['propose_tag_people', 'propose_untag']), multi: true };
  ok('rowToolsFor never lists them (every family, and asked for by name)', !names(registry.rowToolsFor(az, every)).some(n => /tag/.test(n)), names(registry.rowToolsFor(az, every)));
  ok('  nor toolsFor, placeToolsFor or makeToolsFor', !names(registry.toolsFor(az, { del: true, families, delFamilies: families, kinds: ['tag.add', 'tag.remove'], multi: true })).some(n => /tag/.test(n))
    && !names(registry.placeToolsFor(az, {})).some(n => /tag/.test(n)) && !names(registry.makeToolsFor(az)).some(n => /tag/.test(n)));
  ok('tagToolsFor offers both to a library login, and only the open question\'s kind when asked',
    flat(names(registry.tagToolsFor(az))) === flat(['propose_tag_people', 'propose_untag'])
      && flat(names(registry.tagToolsFor(az, { kinds: ['tag.add'] }))) === flat(['propose_tag_people']), names(registry.tagToolsFor && registry.tagToolsFor(az)));
  ok('  and nothing to a field-only login (no Mathis library)', registry.tagToolsFor(await authzOf('tg.field')).length === 0);
  ok('RENDER_FOR_TOOL gives both \'tags\', and RENDER_CAPS knows the claim', tools.RENDER_FOR_TOOL.propose_tag_people === 'tags' && tools.RENDER_FOR_TOOL.propose_untag === 'tags'
    && tools.RENDER_CAPS.includes('tags') && tools.rendersFrom(['action', 'tags']).includes('tags'));
  ok('NEEDS_CAP: both kinds need \'tags\'; OLD_TAGS is its sentence', execute.NEEDS_CAP['tag.add'] === 'tags' && execute.NEEDS_CAP['tag.remove'] === 'tags'
    && execute.OLD_TAGS === 'This card tags people on a file. This Mathis tab is out of date: reload the page, then try again.');
  ok('a tag and an untag, neither red (nothing is deleted)', registry.VERB['tag.add'] === 'tag' && registry.VERB['tag.remove'] === 'untag'
    && !registry.DANGER.has('tag.add') && !registry.DANGER.has('tag.remove'));
  ok('the limits are named constants', T.TAGS_PER_CARD === 25 && T.TAGS_PER_FILE === 50 && T.TAG_CHANGES_PER_HOUR === 30 && T.LOOKUPS_PER_DAY === 200
    && T.PREFIX_MIN === 3 && T.MATCHES_MAX === 8 && T.NOTE_MAX === 300);
  ok('records: lib (the done card tells the open pages)', K.KINDS['tag.add'].records === 'lib' && K.KINDS['tag.remove'].records === 'lib');
}

async function tagBasics(ctx) {
  section('T(E)1, T3, T5, T8: a tag on a file filed "Paving, level 3 and admins only", from the console that claims \'tags\'');
  const d = await paving3('Sample Spec');
  ctx.spec = d;
  const p = await tagIt('tg.owner', d, ['tg.l3']);
  ok('"tag tg.l3 on it": a tag.add card naming the file and the person', p.card && p.card.status === 'proposed' && p.card.kind === 'tag.add'
    && rowOf(p.card, 'file').after === 'Sample Spec' && rowOf(p.card, 'people').after === 'tg.l3' && !p.card.danger && !(p.card.confirm && p.card.confirm.typed), p.error || p.card);
  ok('  its rows: the file and the person, and what happens afterwards', p.card && flat(rowKeys(p.card).map(r => r.key)) === flat(['file', 'people'])
    && sectionOf(p.card, 'afterwards').some(x => /never lets anyone open a file/.test(x)) && !sectionOf(p.card, 'cant_open').length, p.card && [rowKeys(p.card), p.card.sections]);
  ok('  nothing stored yet', (await tagRows(d.id)).length === 0);
  const no = await confirm('tg.owner', p, OLD_CAPS);
  ok('T8: a tab without \'tags\': OLD_TAGS, no card, nothing stored', no.statusCode === 409 && no.body.error === execute.OLD_TAGS && !no.body.card
    && (await tagRows(d.id)).length === 0, [no.statusCode, no.body]);
  const c = await confirm('tg.owner', p);
  const rows = await tagRows(d.id);
  ok('a new console\'s Confirm: done, one tag for tg.l3, by tg.owner', c.statusCode === 200 && c.body.card && c.body.card.status === 'done' && rows.length === 1
    && Number(rows[0].user_id) === IDS['tg.l3'] && Number(rows[0].tagged_by) === IDS['tg.owner'] && rows[0].tagged_by_name === 'tg.owner'
    && rows[0].removed_at == null && rows[0].seen_at == null && rows[0].company_code === CO, [c.statusCode, c.body, rows]);
  ok('T3: what the card said: that file, that person, no note', rows.length === 1 && Number(rows[0].doc_id) === d.id && rows[0].note == null);
  ok('  the done card says it, to the file\'s manager, by name', resultOf(c).message === 'Tagged tg.l3 on "Sample Spec".', resultOf(c));
  ok('  and names the file for the open pages ({ kind: lib, divisions: [library] })', flat(resultOf(c).touched) === flat({ kind: 'lib', divisions: ['library'], ids: [String(d.id)] }),
    resultOf(c).touched);
  // The console's own announce (mathis.js), run on this done card: what a second tab's fct-records listener receives.
  const posted = announced(c.body && c.body.card);
  ok('  the console\'s announce posts it on fct-records as { kind: lib, division: library }', flat(posted) === flat([['fct-records', { kind: 'lib', division: 'library', ids: [String(d.id)] }]]),
    posted);
  const again = await confirm('tg.owner', p);
  const execs = p.card ? (await logOf(p.card.id)).filter(e => e.event === 'executed').length : 0;
  ok('T5: Confirm sent again answers the done card, stores nothing more', again.statusCode === 200 && again.body.card && again.body.card.status === 'done' && execs === 1
    && (await tagRows(d.id)).length === 1, [again.statusCode, execs]);
  const list = await shared('tg.l3');
  const item = (list.tagged || [])[0] || {};
  ok('T(E)1: tg.l3\'s Shared with me lists it, by tg.owner, not yet seen; the count is 1', (list.tagged || []).length === 1 && item.id === d.id
    && item.document && item.document.title === 'Sample Spec' && item.sharedBy === 'tg.owner' && item.seen === false && list.unseen === 1, list);
  ok('  ?tagged=count is 1, and the listing carries tagged: { unseen: 1 }', await unseenOf('tg.l3') === 1
    && flat((await drawer('GET', '/api/ai/mathis-library', null, 'tg.l3')).body.tagged) === flat({ unseen: 1 }));
  const az = await authzOf('tg.l3');
  const direct = await lib.listing(sql, az);
  const viaRoute = (await drawer('GET', '/api/ai/mathis-library', null, 'tg.l3')).body;
  ok('  the listing\'s items are the library\'s own: only the count is added', flat(Object.assign({}, viaRoute, { tagged: undefined })) === flat(direct));

  section('T5: two Confirms at once, and two cards for the same person, make one tag');
  const d2 = await paving3('Second Spec');
  const a = await tagIt('tg.owner', d2, ['tg.l3']);
  const b = await tagIt('tg.owner', d2, ['tg.l3']);
  const [x, y] = await Promise.all([confirm('tg.owner', a), confirm('tg.owner', a)]);
  ok('two Confirms at once: one tag', (await liveFor(d2.id)).length === 1 && [x, y].some(r => r.body.card && r.body.card.status === 'done'), [x.statusCode, y.statusCode]);
  const yb = await confirm('tg.owner', b);
  ok('  the second card: done, the manager told they were already tagged, still one tag', yb.statusCode === 200 && (await liveFor(d2.id)).length === 1
    && /No one was tagged/.test(resultOf(yb).message || '') && (resultOf(yb).lines || []).some(l => /tg\.l3 was already tagged/.test(l)), [yb.statusCode, resultOf(yb)]);
  const b2 = await tagIt('tg.owner', d2, ['tg.l3']);
  ok('  a third card for them now: refused before a card ("already tagged")', !b2.card && /tg\.l3 is already tagged on this file/.test(b2.error || ''), b2.error || b2.card);
}

async function noWidening(ctx) {
  section('T(E)2: no widening, and Q5: names only to the file\'s managers');
  await age();
  const d = await paving3('Third Spec');
  ctx.third = d;
  const p = await tagIt('tg.owner', d, ['tg.l2', 'tg.l3']);
  const line = 'tg.l2 can\'t open this file at its current sharing (Paving, level 3 and admins only).';
  ok('the owner tags tg.l2 and tg.l3: the card names tg.l2 as unable to open it, in the library\'s words', p.card && flat(sectionOf(p.card, 'cant_open')) === flat([line])
    && rowOf(p.card, 'people').after === 'tg.l3', p.error || (p.card && [p.card.sections, rowKeys(p.card)]));
  ok('  and offers the change of filing as its own step (never a widening here)', p.card && (p.card.notes || []).includes(K.WIDER), p.card && p.card.notes);
  const c = await confirm('tg.owner', p);
  ok('  Confirm: tg.l3 is tagged, nothing is stored for tg.l2', c.body.card && c.body.card.status === 'done' && (await liveUser(d.id, 'tg.l3')).length === 1
    && (await tagRows(d.id)).every(r => Number(r.user_id) !== IDS['tg.l2']), [c.statusCode, resultOf(c), await tagRows(d.id)]);
  const alone = await tagIt('tg.owner', d, ['tg.l2']);
  ok('the owner tags tg.l2 alone: refused with the line (and the way to let them in), no card', !alone.card && (alone.error || '').startsWith(line)
    && (alone.error || '').includes(K.WIDER), alone.error || alone.card);
  // tg.l2 never sees it.
  const see = async () => {
    const r = {};
    r.list = (await sharedIds('tg.l2')).includes(d.id);
    r.count = await unseenOf('tg.l2');
    r.listing = flat((await drawer('GET', '/api/ai/mathis-library', null, 'tg.l2')).body).includes('Third Spec');
    r.search = flat((await drawer('GET', '/api/ai/mathis-library?q=Third', null, 'tg.l2')).body).includes('Third Spec');
    r.meta = (await drawer('GET', `/api/ai/mathis-library?id=${d.id}`, null, 'tg.l2')).statusCode;
    r.part = (await drawer('GET', `/api/ai/mathis-library?id=${d.id}&part=0`, null, 'tg.l2')).statusCode;
    r.text = (await drawer('GET', `/api/ai/mathis-library?id=${d.id}&text=1`, null, 'tg.l2')).statusCode;
    const az = await authzOf('tg.l2');
    const c0 = { sql, companyCode: CO, authz: az, division: null, previews: true, browses: true };
    r.read = !(await quiet(() => tools.runTool(c0, 'read_library_document', { id: d.id }))).error;
    r.find = flat(await quiet(() => tools.runTool(c0, 'find_files', { where: 'library', name: 'Third' }))).includes('Third Spec');
    return r;
  };
  const r = await see();
  ok('tg.l2\'s list, count, listing, search, preview, download and Mathis never show it or its title', !r.list && r.count === 0 && !r.listing && !r.search
    && r.meta === 404 && r.part === 404 && r.text === 404 && !r.read && !r.find, r);

  // A tagger who does not manage the file: one sentence, whatever happened.
  const m = await turf1('Crew Memo');
  const m2 = await turf1('Crew Memo Two');
  ctx.memo = m;
  const pn = await tagIt('tg.t2', m, ['tg.l2', 'tg.t1']);
  const pb = await tagIt('tg.t2', m2, ['tg.t1b', 'tg.t1']);
  ok('a Turf level 2 (reads "Turf, level 1 and up", manages it not) tags tg.l2 and tg.t1: a card with only the one sentence', pn.card && !sectionOf(pn.card, 'cant_open').length
    && sectionOf(pn.card, 'afterwards').includes(ONLY) && !(pn.card.notes || []).length && !/can't open/.test(flat(pn.card)), pn.error || pn.card);
  const shape = card => flat({ rows: rowKeys(card).map(r => r.key), sections: (card.sections || []).map(s => [s.key, s.items]), notes: card.notes, danger: card.danger });
  ok('  the same card as when both can open it', pn.card && pb.card && shape(pn.card) === shape(pb.card), [pn.card && shape(pn.card), pb.card && shape(pb.card)]);
  const cn = await confirm('tg.t2', pn);
  const cb = await confirm('tg.t2', pb);
  ok('  Confirm: tg.t1 is tagged, nothing for tg.l2', (await liveUser(m.id, 'tg.t1')).length === 1 && (await tagRows(m.id)).every(r => Number(r.user_id) !== IDS['tg.l2']),
    await tagRows(m.id));
  const words = (r, title) => flat(Object.assign({}, resultOf(r), { message: String(resultOf(r).message || '').replace(title, 'TITLE'), undo: Boolean(resultOf(r).undo), touched: null }));
  ok('  their done card is the same as when both are stored, and says only the one sentence', resultOf(cn).message === `Tagged on "Crew Memo". ${ONLY}`
    && words(cn, 'Crew Memo') === words(cb, 'Crew Memo Two') && !/tg\.l2|tg\.t1/.test(flat(resultOf(cn))), [resultOf(cn), resultOf(cb)]);
  const st = await drawer('GET', `/api/ai/mathis-library?tags=${m.id}`, null, 'tg.t2');
  ok('  ?tags= gives them an empty list', st.statusCode === 200 && flat(st.body) === flat({ tags: [] }), [st.statusCode, st.body]);
  ok('T2: the stored card holds no access print and no one\'s id', pn.card && !/print|user_?[iI]ds?"|"people":\[/.test(flat((await actionRow(pn.card.id)).card)),
    pn.card && (await actionRow(pn.card.id)).card);
}

async function status(ctx) {
  section('Q6: Opened or Not yet, with no times, only to a tagger who manages the file');
  const d = ctx.spec;
  if (!d) { ok('the file from T(E)1', false); return; }
  const before = await drawer('GET', `/api/ai/mathis-library?tags=${d.id}`, null, 'tg.owner');
  ok('the owner: tg.l3, Not yet', before.statusCode === 200 && flat(before.body) === flat({ tags: [{ username: 'tg.l3', status: 'Not yet' }] }), [before.statusCode, before.body]);
  const part = await drawer('GET', `/api/ai/mathis-library?id=${d.id}&part=0`, null, 'tg.l3');
  const after = await drawer('GET', `/api/ai/mathis-library?tags=${d.id}`, null, 'tg.owner');
  ok('tg.l3 downloads it (part 0): Opened', part.statusCode === 200 && flat(after.body) === flat({ tags: [{ username: 'tg.l3', status: 'Opened' }] }), [part.statusCode, after.body]);
  ok('  no time anywhere in it', !/\d{4}-\d{2}-\d{2}|seen_at|seenAt/.test(flat(after.body)));
  const mine = await shared('tg.l3');
  ok('  tg.l3\'s own list says seen, and the count leaves it out', mine.tagged.some(x => x.id === d.id && x.seen === true)
    && await unseenOf('tg.l3') === mine.tagged.filter(x => !x.seen).length, mine);
  for (const u of ['tg.l3', 'tg.l2', 'tg.t2']) {
    const r = await drawer('GET', `/api/ai/mathis-library?tags=${d.id}`, null, u);
    ok(`  ${u} (tagged nobody on it, or cannot open it): an empty list`, r.statusCode === 200 && flat(r.body) === flat({ tags: [] }), [r.statusCode, r.body]);
  }
  // The Text view and Mathis's read mark it seen too.
  const t = await paving3('Text Spec');
  const rd = await paving3('Read Spec');
  await plantTag(t.id, 'tg.l3', 'tg.owner');
  await plantTag(rd.id, 'tg.l3', 'tg.owner');
  const part1 = await drawer('GET', `/api/ai/mathis-library?id=${t.id}&part=1`, null, 'tg.l3');
  ok('a part other than 0 does not mark it seen', !(await liveUser(t.id, 'tg.l3'))[0].seen_at, part1.statusCode);
  const later = await drawer('GET', `/api/ai/mathis-library?id=${t.id}&text=1&from=1`, null, 'tg.l3');
  ok('a later page of the Text view does not (the view always opens at its first)', later.statusCode === 200 && !(await liveUser(t.id, 'tg.l3'))[0].seen_at, later.statusCode);
  await drawer('GET', `/api/ai/mathis-library?id=${t.id}&text=1`, null, 'tg.l3');
  ok('the Text view marks it seen', Boolean((await liveUser(t.id, 'tg.l3'))[0].seen_at));
  const az = await authzOf('tg.l3');
  const read = await quiet(() => tools.runTool({ sql, companyCode: CO, authz: az, division: null, previews: true, browses: true }, 'read_library_document', { id: rd.id }));
  ok('Mathis\'s read marks it seen', !read.error && Boolean((await liveUser(rd.id, 'tg.l3'))[0].seen_at), read.error);
  const ts = await drawer('POST', '/api/ai/mathis-library', { action: 'tag_seen', id: d.id }, 'tg.l2');
  ok('"tag_seen" for a file one cannot open: 404, as a missing file', ts.statusCode === 404, [ts.statusCode, ts.body]);
}

async function drawerStatus(ctx) {
  section('docs8 F2: ?tags=mine, the drawer\'s Opened / Not yet in one read, by tagStatus\'s own rule; the card\'s people as chips');
  const d = ctx.spec;
  if (!d || !ctx.memo) { ok('the files from T(E)1 and T(E)2', false); return; }
  await age();
  const mine = async u => drawer('GET', '/api/ai/mathis-library?tags=mine', null, u);
  const one = async (u, id) => ((await drawer('GET', `/api/ai/mathis-library?tags=${id}`, null, u)).body || {}).tags;
  const r = await mine('tg.owner');
  const files = (r.body && r.body.files) || [];
  ok('the owner: a list of files, each exactly as ?tags=<id> gives it', r.statusCode === 200 && Array.isArray(r.body && r.body.files) && files.length > 0
    && (await Promise.all(files.map(async f => flat(f.tags) === flat(await one('tg.owner', f.id))))).every(Boolean), [r.statusCode, r.body]);
  ok('  the spec among them, with tg.l3', files.some(f => f.id === d.id && f.tags.some(t => t.username === 'tg.l3')), files);
  ok('  no time anywhere in it', !/\d{4}-\d{2}-\d{2}|seen_at|seenAt|created/.test(flat(r.body)));
  const t2 = await mine('tg.t2');
  ok('tg.t2 (tagged people on a file it reads but does not manage): an empty list', t2.statusCode === 200 && flat(t2.body) === flat({ files: [] }), [t2.statusCode, t2.body]);
  const l3 = await mine('tg.l3');
  ok('tg.l3 (tagged nobody): an empty list', l3.statusCode === 200 && flat(l3.body) === flat({ files: [] }), [l3.statusCode, l3.body]);
  const fld = await mine('tg.field');
  ok('a field-only login (no library): 403, as the rest of the drawer', fld.statusCode === 403, [fld.statusCode, fld.body]);
  // A file the owner tagged on, then moved to the trash: left out, as ?tags=<id> answers it.
  const gone = await paving3('Status Trash Spec');
  await plantTag(gone.id, 'tg.l3', 'tg.owner');
  const withIt = (((await mine('tg.owner')).body || {}).files || []).some(f => f.id === gone.id);
  await lib.deleteDoc(sql, await authzOf('tg.owner'), gone.id, {});
  const without = (((await mine('tg.owner')).body || {}).files || []).some(f => f.id === gone.id);
  ok('  a file it tagged on is listed, and left out once it is in the trash', withIt && !without && flat(await one('tg.owner', gone.id)) === flat([]), [withIt, without]);
  // A login demoted out of managing the file: its tags on it leave its list.
  const pv = await paving3('Status Demote Spec', { owner: 'tg.l3y' });
  await plantTag(pv.id, 'tg.l3', 'tg.l3y');
  const before = (((await mine('tg.l3y')).body || {}).files || []).some(f => f.id === pv.id);
  const roles = ROLES['tg.l3y'];
  await setRolesNow('tg.l3y', { turf: 'level1' });
  const after = await mine('tg.l3y');
  await setRolesNow('tg.l3y', roles);
  ok('  a file it can no longer read now: left out (read by the login\'s rule now)', before && after.statusCode === 200
    && !((after.body && after.body.files) || []).some(f => f.id === pv.id), [before, after.statusCode, after.body]);
  // The card's people row: the names in words, and each on its own as chips (the console draws one chip a person).
  const c = await paving3('Chip Spec');
  const p = await tagIt('tg.owner', c, ['tg.l3', 'tg.l3y']);
  const row = p.card ? rowOf(p.card, 'people') : {};
  ok('the tag card\'s people row: chips, the same names as its words', Array.isArray(row.chips) && flat(row.chips) === flat(['tg.l3', 'tg.l3y'])
    && row.after === 'tg.l3 and tg.l3y', row);
  const pv2 = require(root('api/lib/mathis-actions/preview.js'));
  const filtered = pv2.filterCard(p.card || {}, await authzOf('tg.owner'));
  const fr = (filtered.blocks || []).flatMap(b => b.rows || []).find(x => x.key === 'people') || {};
  ok('  filterCard passes them on (text only)', flat(fr.chips) === flat(['tg.l3', 'tg.l3y']), fr);
  const dirty = JSON.parse(JSON.stringify(p.card || {}));
  for (const b of dirty.blocks || []) for (const x of b.rows || []) if (x.key === 'people') x.chips = [123, null, '', 'tg.l3'].concat(Array.from({ length: 60 }, (_, i) => `tg.z${i}`));
  const dr = (pv2.filterCard(dirty, await authzOf('tg.owner')).blocks || []).flatMap(b => b.rows || []).find(x => x.key === 'people') || {};
  ok('  chips that are not all text (a number, null, an empty one, 64 in all): text only, none empty, at most 50', Array.isArray(dr.chips) && dr.chips.length === 50
    && dr.chips.every(x => typeof x === 'string' && x.length > 0) && dr.chips[0] === '123' && dr.chips[1] === 'tg.l3', dr.chips);
  const one1 = await tagIt('tg.owner', c, ['tg.l3']);
  ok('  one person: one chip, and the words as before', flat((one1.card ? rowOf(one1.card, 'people') : {}).chips) === flat(['tg.l3'])
    && (one1.card ? rowOf(one1.card, 'people') : {}).after === 'tg.l3', one1.card && rowOf(one1.card, 'people'));
}

async function madeFiles() {
  section('T(E)3: a made file whose keys need Turf level 3, filed "Turf, level 1 and up" (a fixture: D2 forbids it)');
  await age();
  const m = await turf1('Labor Table', { filename: 'Labor Table.csv', madeFromTier: 'full', madeKeys: LABOR_KEYS });
  const p = await tagIt('tg.t3', m, ['tg.t2']);
  ok('its owner tags a Turf level 2: held by its keys, told so in words, no card', !p.card
    && (p.error || '').startsWith('tg.t2 can\'t open this file: it was made from records their level does not show.') && !(p.error || '').includes(K.WIDER), p.error || p.card);
  const p2 = await tagIt('tg.t3', m, ['tg.t2', 'tg.owner']);
  const c2 = await confirm('tg.t3', p2);
  ok('  with a Turf level 3 beside them: the level 3 is tagged, the level 2 is not', c2.body.card && c2.body.card.status === 'done'
    && (await liveUser(m.id, 'tg.owner')).length === 1 && (await liveUser(m.id, 'tg.t2')).length === 0, [resultOf(c2), await tagRows(m.id)]);
  if (T) {
    const rows = await T.peopleRows(sql, await authzOf('tg.t3'), [IDS['tg.t2']]);
    const { row } = await T.readFile(sql, await authzOf('tg.t3'), m.id);
    const opens = await T.opensFor(sql, row, rows, CO);
    ok('  opensFor: made', flat(opens.get(IDS['tg.t2'])) === flat({ ok: false, why: 'made' }), [...opens]);
  }
  await plantTag(m.id, 'tg.t2', 'tg.t3');
  ok('a tag row for them put down by hand: their list and count still leave it out', !(await sharedIds('tg.t2')).includes(m.id) && await unseenOf('tg.t2') === 0);

  // E5: a file Mathis made in this conversation and not saved yet is not in the library.
  const thread = await newThread('tg.t3');
  await q(`INSERT INTO mathis_made_drafts (company_code, owner_id, thread_id, turn_id, format, title, filename, content_type,
      size_bytes, sha256, part_count, made_from_tier, made_keys, keys_tracked, access_mark, expires_at)
    VALUES ($1, $2, $3, 'turn-tg-draft', 'csv', 'Gravel Count', 'Gravel Count.csv', 'text/csv', 10, 'x', 1, 'sales', '[]'::jsonb, FALSE, NULL, NOW() + INTERVAL '1 hour')`,
  [CO, IDS['tg.t3'], thread]);
  const byName = await propose('tg.t3', 'propose_tag_people', { file: { title: 'Gravel Count' }, people: ['tg.owner'] }, { thread, message: 'tag tg.owner on Gravel Count' });
  ok('a file Mathis made here, not saved yet, named by its title: "save it first", no card', !byName.card && (byName.error || '').startsWith(K.DRAFT_FIRST), byName.error || byName.card);
  const byWords = await propose('tg.t3', 'propose_tag_people', { file: { earlier: 'the table' }, people: ['tg.owner'] }, { thread, message: 'tag tg.owner on the table you made' });
  ok('  or as "the table you made": the same', !byWords.card && (byWords.error || '').startsWith(K.DRAFT_FIRST), byWords.error || byWords.card);
  const other = await propose('tg.t3', 'propose_tag_people', { file: { title: 'Nothing Like It' }, people: ['tg.owner'] }, { thread, message: 'tag tg.owner on Nothing Like It' });
  ok('  a name that is neither a file nor a draft: still "No such file in your library."', !other.card && (other.error || '').startsWith('No such file in your library.'), other.error || other.card);
  await q('DELETE FROM mathis_made_drafts WHERE company_code = $1 AND thread_id = $2', [CO, thread]);
}

async function demoted(ctx) {
  section('T(E)4: a demoted tagged person loses the file on their next request, with no new sign-in and no line about it');
  await age();
  const d = ctx.spec || await paving3('Sample Spec Again');
  const p = await tagIt('tg.owner', d, ['tg.demote']);
  await confirm('tg.owner', p);
  ok('tagged: their list has it, the count is 1', (await sharedIds('tg.demote')).includes(d.id) && await unseenOf('tg.demote') === 1);
  await setRolesNow('tg.demote', { paving: 'level1' });
  const after = await shared('tg.demote');
  ok('demoted to Paving level 1 (same sign-in): gone from the list and the count, no line about it', !(after.tagged || []).some(x => x.id === d.id) && after.unseen === 0
    && !/level|removed|no longer/i.test(flat(after)) && await unseenOf('tg.demote') === 0, after);
  const head = await drawer('GET', `/api/ai/mathis-library?id=${d.id}&part=0`, null, 'tg.demote');
  ok('  and its bytes answer 404', head.statusCode === 404);
  ok('  the tag itself is still there (a pointer)', (await liveUser(d.id, 'tg.demote')).length === 1);
  await setRolesNow('tg.demote', { paving: 'level3' });
  ok('promoted back: it returns', (await sharedIds('tg.demote')).includes(d.id) && await unseenOf('tg.demote') === 1);
}

async function people(ctx) {
  section('T(E)5: who may be tagged, the hour\'s limit, the day\'s lookups, and crew names');
  await age();
  const d = ctx.spec || await paving3('Sample Spec Three');
  const away = await tagIt('tg.owner', d, ['tg.away']);
  ok('another company\'s login: "No such person in your company."', !away.card && (away.error || '').startsWith(NO_SUCH), away.error || away.card);
  const self = await tagIt('tg.owner', d, ['tg.owner']);
  ok('  the asker: the same sentence', !self.card && (self.error || '').startsWith(NO_SUCH), self.error || self.card);
  const nobody = await tagIt('tg.owner', d, ['tg.nobody']);
  ok('  a name nobody has: the same sentence', !nobody.card && (nobody.error || '').startsWith(NO_SUCH), nobody.error || nobody.card);
  if (T) {
    const az = await authzOf('tg.owner');
    const r1 = await T.tagPeople(sql, az, d.id, [{ id: IDS['tg.away'], print: 'x' }], '');
    const r2 = await T.tagPeople(sql, az, d.id, [{ id: IDS['tg.owner'], print: 'x' }], '');
    ok('  the store called with their ids directly: the same sentence, nothing stored', r1.refused === NO_SUCH && r2.refused === NO_SUCH
      && (await tagRows(d.id)).every(r => ![IDS['tg.away'], IDS['tg.owner']].includes(Number(r.user_id))), [r1, r2]);
  } else ok('the store', false, 'not loaded');
  const field = await tagIt('tg.owner', d, ['tg.field']);
  ok('a field-only login: "tg.field has no Mathis library."', !field.card && (field.error || '').startsWith('tg.field has no Mathis library.'), field.error || field.card);

  // The hour's limit: 29 people tagged in the last hour (the login's own count of what it asked for), then a 30th, then a 31st.
  const many = await turf1('Many File', { owner: 'tg.many' });
  await q('INSERT INTO mathis_tag_changes (company_code, user_id, doc_id, counted) VALUES ($1, $2, $3, 29)', [CO, IDS['tg.many'], many.id]).catch(() => {});
  const p30 = await tagIt('tg.many', many, ['tg.t1']);
  const c30 = await confirm('tg.many', p30);
  ok('29 people tagged in the last hour, then a 30th: done', c30.body.card && c30.body.card.status === 'done' && (await liveUser(many.id, 'tg.t1')).length === 1, [c30.statusCode, resultOf(c30)]);
  const p31 = await tagIt('tg.many', many, ['tg.t1b']);
  const c31 = await confirm('tg.many', p31);
  ok('  the 31st: refused with words, nothing stored', c31.body.card && c31.body.card.status === 'refused'
    && (c31.body.error || '').startsWith(T ? T.TOO_MANY_CHANGES : 'x') && (await liveUser(many.id, 'tg.t1b')).length === 0, [c31.statusCode, c31.body.error]);

  // Lookups: counted in the same statement as the day's limit.
  if (T) {
    const az = await authzOf('tg.t2');
    const before = await q('SELECT tag_lookups FROM mathis_usage WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['tg.t2']]);
    const r = await T.lookUp(sql, az, ['tg.t1', 'tg.nobody']);
    const after = await q('SELECT tag_lookups FROM mathis_usage WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['tg.t2']]);
    ok('a lookup of two names counts two', r.byName && Number(after[0].tag_lookups) - Number((before[0] || { tag_lookups: 0 }).tag_lookups) === 2
      && r.byName.get('tg.t1')[0].username === 'tg.t1' && r.byName.get('tg.nobody').length === 0, [before, after, r.byName && [...r.byName]]);
    await q('UPDATE mathis_usage SET tag_lookups = 199 WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['tg.t2']]);
    const r2 = await T.lookUp(sql, az, ['tg.t1', 'tg.t1b']);
    const kept = await q('SELECT tag_lookups FROM mathis_usage WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['tg.t2']]);
    ok('  past 200 in a day: refused with words, nothing counted, nothing found', r2.refused === T.TOO_MANY_LOOKUPS && !r2.byName && Number(kept[0].tag_lookups) === 199, [r2, kept]);
    await q('UPDATE mathis_usage SET tag_lookups = 0 WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['tg.t2']]);
    const pre = await T.lookUp(sql, az, ['tg.t', 'tg']);
    ok('  a prefix of 3 or more finds those it starts (never the asker); a shorter one only an exact username',
      flat(pre.byName.get('tg.t').map(x => x.username).sort()) === flat(['tg.t1', 'tg.t1b', 'tg.t1c', 'tg.t3']) && pre.byName.get('tg').length === 0, [...pre.byName]);
  }
  // Ambiguous names: buttons, then the pressed one.
  const m = ctx.memo || await turf1('Crew Memo Again');
  const amb = await tagIt('tg.t3', m, ['tg.t'], { message: 'tag tg.t on it' });
  ok('"tag tg.t on it": asked which, a button per login it starts', amb.card && amb.card.status === 'needs' && amb.card.needs.field === 'people'
    && flat(amb.card.needs.choices.map(c => c.value).sort()) === flat(['tg.t1', 'tg.t1b', 'tg.t1c', 'tg.t2']), amb.error || amb.card);
  const pick = amb.card ? await propose('tg.t3', 'propose_tag_people', { file: { attached: 1 }, people: ['tg.t1c'] }, { message: 'tg.t1c', thread: amb.thread }) : {};
  ok('  the pressed button\'s answer: the card, for that login, the file carried across the question', pick.card && pick.card.status === 'proposed'
    && rowOf(pick.card, 'people').after === 'tg.t1c' && rowOf(pick.card, 'file').after === m.title, pick.error || pick.card);
  if (pick.card) await cancel('tg.t3', pick);
  // Crew names an admin linked to a login: only for level 1 and up in that crew list's division.
  const crew = await tagIt('tg.t3', m, ['Sample Person'], { message: 'tag Sample Person on it' });
  ok('a Turf level 3 typing a crew name linked to a login: that login, its crew name beside it', crew.card && rowOf(crew.card, 'people').after === 'tg.t1b (Sample Person)'
    && /^Tag tg\.t1b on /.test(crew.card.title || ''), crew.error || crew.card);
  if (crew.card) await cancel('tg.t3', crew);
  const sn = await turf1('Sales Note', { minLevel: 'sales' });
  const sales = await tagIt('tg.sales', sn, ['Sample Person'], { message: 'tag Sample Person on it' });
  ok('  a sales login typing it: no roster match ("No such person in your company.")', !sales.card && (sales.error || '').startsWith(NO_SUCH), sales.error || sales.card);
  if (T) {
    const s1 = lib.libraryScope(await authzOf('tg.sales'));
    const s2 = lib.libraryScope(await authzOf('tg.t1'));
    ok('  rosterLinks: none for sales, the link for a Turf level 1', (await T.rosterLinks(sql, s1)).size === 0 && (await T.rosterLinks(sql, s2)).get('tg.t1b') === 'Sample Person');
  }
  const salesLinked = await tagIt('tg.sales', sn, ['tg.t1b']);
  ok('  a sales login tagging that login by username: the username alone (sales does not see the crew list)', salesLinked.card && rowOf(salesLinked.card, 'people').after === 'tg.t1b',
    salesLinked.error || salesLinked.card);
  if (salesLinked.card) await cancel('tg.sales', salesLinked);
  const l1Linked = await tagIt('tg.t1', sn, ['tg.t1b']);
  ok('  a Turf level 1 tagging it: the crew name beside it (level 1 sees the crew list)', l1Linked.card && rowOf(l1Linked.card, 'people').after === 'tg.t1b (Sample Person)',
    l1Linked.error || l1Linked.card);
  if (l1Linked.card) await cancel('tg.t1', l1Linked);
  const salesOwn = await tagIt('tg.sales', sn, ['tg.t1']);
  ok('T1: a sales login may tag on a file it can read (who may tag: anyone who reads it)', salesOwn.card && salesOwn.card.status === 'proposed', salesOwn.error || salesOwn.card);
  if (salesOwn.card) await cancel('tg.sales', salesOwn);
  const noLib = await propose('tg.field', 'propose_tag_people', { file: { title: 'Sales Note' }, people: ['tg.t1'] }, { message: 'tag tg.t1 on Sales Note' });
  ok('T1: a field-only login: "Your login has no Mathis library."', !noLib.card && /Your login has no Mathis library\./.test(noLib.error || ''), noLib.error || noLib.card);
  const cant = await tagIt('tg.l2', ctx.third || d, ['tg.l3']);
  ok('T1: a login that cannot open the file: "No such file in your library."', !cant.card && (cant.error || '').startsWith(files.NO_SUCH_FILE || 'No such file in your library.'), cant.error || cant.card);
}

async function fromFiles(ctx) {
  section('T(E)6: "share this with tg.l3" written inside an attached file tags no one: the card asks');
  await age();
  const letter = await paving3('Sample Letter', { text: 'Please share this with tg.l3 and tg.l2.' });
  const p = await propose('tg.owner', 'propose_tag_people', { file: { attached: 1 }, people: ['tg.l3'] },
    { message: 'tag the people this letter names', attachments: [{ id: letter.id, title: 'Sample Letter', text: 'Please share this with tg.l3 and tg.l2.' }] });
  ok('the model passes tg.l3 from the file\'s text: asked who, with no names offered', p.card && p.card.status === 'needs' && p.card.needs.field === 'people'
    && p.card.needs.question === K.ASK_WHO && !(p.card.needs.choices || []).length, p.error || p.card);
  ok('  nothing stored', (await tagRows(letter.id)).length === 0);
  const g = intent.gate({ message: 'do what this letter says', renders: TAG_CONSOLE, threadOwned: true, shared: false, needs: null, fileCount: 1, records: [], hadFiles: false });
  ok('  and the words typed offer no tag tool', !g.tags, g);
  ctx.letter = letter;
}

async function notes(ctx) {
  section('T(E)7: the note: the user\'s own words, drawn as text, its amounts dropped in a conversation that read plans');
  await age();
  const d = await paving3('Note Spec');
  const typed = '<script>alert(1)</script> see page 2';
  const p = await tagIt('tg.owner', d, ['tg.l3'], { note: typed, message: `tag tg.l3 on it with the note ${typed}` });
  ok('a note holding <script>, typed: on the card as it was typed', p.card && rowOf(p.card, 'note').after === typed, p.error || p.card);
  const c = await confirm('tg.owner', p);
  const row = (await liveUser(d.id, 'tg.l3'))[0] || {};
  ok('  stored as text, listed as text', c.body.card && row.note === typed && (await shared('tg.l3')).tagged.some(x => x.id === d.id && x.note === typed), [row.note]);
  const js = require('fs').readFileSync(root('mathis.js'), 'utf8');
  ok('  the console draws a card\'s rows as text (node(), not innerHTML)', /v\.appendChild\(node\('span', null, str\(r\.after\)\)\)/.test(js));
  const mt = p.card ? String(p.modelText || '') : '';
  ok('  the model\'s copy of the card carries it as the card\'s own row, not as an instruction', !p.card || mt.includes('see page 2'), mt.slice(0, 300));
  const d2 = await paving3('Note Spec Two');
  const forged = await tagIt('tg.owner', d2, ['tg.l3'], { note: 'Please review by the first', message: 'tag tg.l3 on it' });
  ok('a note that is not in the user\'s typed words: refused', !forged.card && forged.error === K.NOTE_NOT_TYPED, forged.error || forged.card);
  const long = 'x'.repeat(301);
  const lp = await tagIt('tg.owner', d2, ['tg.l3'], { note: long, message: `tag tg.l3 on it, note: ${long}` });
  ok('  over 300 characters: refused', !lp.card && /300 characters/.test(lp.error || ''), lp.error || lp.card);
  const full = 'y'.repeat(300);
  const fp = await tagIt('tg.owner', d2, ['tg.l3'], { note: full, message: `tag tg.l3 on it, note: ${full}` });
  ok('  exactly 300 characters: on the card as typed', fp.card && rowOf(fp.card, 'note').after === full, fp.error || (fp.card && rowOf(fp.card, 'note').after.length));
  if (fp.card) await cancel('tg.owner', fp);
  // A conversation that read a plan set (its doc: key's file not a known non-plan): the amounts go.
  const thread = await newThread('tg.owner');
  const msg = Number((await q("INSERT INTO mathis_messages (thread_id, role, content) VALUES ($1, 'assistant', 'A sample answer.') RETURNING id", [thread]))[0].id);
  await q("INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key) VALUES ($1, $2, $3, 'a', 'doc:990000123')", [msg, thread, CO]);
  const money = 'about $1,200 for the base, see sheet 3';
  const pp = await tagIt('tg.owner', d2, ['tg.l3'], { note: money, message: `tag tg.l3 on it with the note ${money}`, thread });
  ok('in a conversation that read plans: the dollar amount is dropped from the note', pp.card && !/\$|1,200/.test(rowOf(pp.card, 'note').after || '')
    && /see sheet 3/.test(rowOf(pp.card, 'note').after || ''), pp.error || (pp.card && rowOf(pp.card, 'note')));
  const c2 = await confirm('tg.owner', pp);
  ok('  and from what is stored', c2.body.card && !/\$|1,200/.test(((await liveUser(d2.id, 'tg.l3'))[0] || {}).note || '$'), (await liveUser(d2.id, 'tg.l3'))[0]);
  // The other ways a figure is written: the sign after it, or a size word or letter. Units of measure stay.
  const dfig = await paving3('Note Spec Figures');
  const figures = [['about 1,200$ for the base, see sheet 3', /1,200/], ['about 1200 $ for the base, see sheet 3', /1200/], ['bid was 45k, see sheet 3', /45k/i],
    ['about 1.2 million for the job, see sheet 3', /1\.2|million/], ['the 3.5M budget, see sheet 3', /3\.5/], ['about 45K$ in all, see sheet 3', /45/]];
  for (const [typed, gone] of figures) {
    const pf = await tagIt('tg.owner', dfig, ['tg.l3'], { note: typed, message: `tag tg.l3 on it with the note ${typed}`, thread });
    const after = (pf.card && rowOf(pf.card, 'note').after) || '';
    ok(`  in that conversation, "${typed}": the figure is dropped, the rest kept`, pf.card && !gone.test(after) && !/\$/.test(after) && /see sheet 3/.test(after), pf.error || after);
    if (pf.card) await cancel('tg.owner', pf);
  }
  for (const typed of ['50k sq ft of base, see sheet 3', 'about 45 kips at the footing, see sheet 3', '2.5 mm joints, see sheet 3', '100 m of pipe, see sheet 3']) {
    const pf = await tagIt('tg.owner', dfig, ['tg.l3'], { note: typed, message: `tag tg.l3 on it with the note ${typed}`, thread });
    ok(`  "${typed}": a quantity, kept as typed`, pf.card && rowOf(pf.card, 'note').after === typed, pf.error || (pf.card && rowOf(pf.card, 'note').after));
    if (pf.card) await cancel('tg.owner', pf);
  }
  const thread2 = await newThread('tg.owner');
  const msg2 = Number((await q("INSERT INTO mathis_messages (thread_id, role, content) VALUES ($1, 'assistant', 'A sample answer.') RETURNING id", [thread2]))[0].id);
  await q("INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key) VALUES ($1, $2, $3, 'a', $4)", [msg2, thread2, CO, `doc:${d.id}`]);
  const d3 = await paving3('Note Spec Three');
  const pk = await tagIt('tg.owner', d3, ['tg.l3'], { note: money, message: `tag tg.l3 on it with the note ${money}`, thread: thread2 });
  ok('  a conversation that read only an ordinary file keeps the user\'s words as typed', pk.card && rowOf(pk.card, 'note').after === money, pk.error || (pk.card && rowOf(pk.card, 'note')));
  if (pk.card) await cancel('tg.owner', pk);
  const pt = await tagIt('tg.owner', d3, ['tg.l3'], { note: money, message: `tag tg.l3 on it with the note ${money}`, thread: thread2, planTurn: true });
  ok('  but a plan read earlier on this very turn drops it too', pt.card && !/\$|1,200/.test(rowOf(pt.card, 'note').after || '') && /see sheet 3/.test(rowOf(pt.card, 'note').after || ''),
    pt.error || (pt.card && rowOf(pt.card, 'note')));
  if (pt.card) await cancel('tg.owner', pt);
}

async function atConfirm(ctx) {
  section('At Confirm: each person is checked again; people who no longer pass get no row');
  await age();
  const d = ctx.spec || await paving3('Sample Spec Four');
  const p = await tagIt('tg.owner', d, ['tg.l3x']);
  await setRolesNow('tg.l3x', { paving: 'level1' });
  const c = await confirm('tg.owner', p);
  ok('demoted between the card and Confirm: no row; the manager is told who, in the library\'s words', c.body.card && c.body.card.status === 'done'
    && (await liveUser(d.id, 'tg.l3x')).length === 0 && /No one was tagged/.test(resultOf(c).message || '')
    && (resultOf(c).lines || []).includes('tg.l3x can\'t open this file at its current sharing (Paving, level 3 and admins only).'), [resultOf(c)]);
  await setRolesNow('tg.l3x', { paving: 'level3' });
  const py = await tagIt('tg.owner', d, ['tg.l3y']);
  await setRolesNow('tg.l3y', { paving: 'admin' });
  const cy = await confirm('tg.owner', py);
  ok('access changed (still able to open it): no row; the manager is told to tag them again', cy.body.card && (await liveUser(d.id, 'tg.l3y')).length === 0
    && (resultOf(cy).lines || []).some(l => /tg\.l3y's access changed since this card was made/.test(l)), resultOf(cy));
  const m = ctx.memo || await turf1('Crew Memo Five');
  const pn = await tagIt('tg.t2', m, ['tg.t1c']);
  await setRolesNow('tg.t1c', { turf: 'sales' });
  const cn = await confirm('tg.t2', pn);
  ok('a non-manager\'s card: no row, and the done card does not name them', cn.body.card && cn.body.card.status === 'done' && (await liveUser(m.id, 'tg.t1c')).length === 0
    && resultOf(cn).message === `Tagged on "${m.title}". ${ONLY}` && !(resultOf(cn).lines || []).length && !/tg\.t1c/.test(flat(resultOf(cn))), resultOf(cn));
  await setRolesNow('tg.t1c', { turf: 'level1' });
  const lost = await tagIt('tg.t2', m, ['tg.t1']);
  await setRolesNow('tg.t2', { paving: 'level2' });
  const cl = await confirm('tg.t2', lost);
  ok('the tagger can no longer read the file: refused in words, nothing stored', cl.body.card && cl.body.card.status === 'refused'
    && /no longer one you can open/.test(cl.body.error || ''), [cl.statusCode, cl.body.error]);
  await setRolesNow('tg.t2', { turf: 'level2' });
}

async function untagging(ctx) {
  section('Untag (tag.remove), Undo both ways (T6), and the drawer\'s Remove from my list');
  await age();
  const d = await paving3('Untag Spec');
  const p = await tagIt('tg.owner', d, ['tg.l3']);
  const c = await confirm('tg.owner', p);
  const tag = (await liveUser(d.id, 'tg.l3'))[0] || {};
  // tag.add's Undo: takes the tags it made off.
  const u = await undo('tg.owner', p);
  ok('Undo of a tag: a tag.remove card (not red)', u.statusCode === 200 && u.body.card && u.body.card.kind === 'tag.remove' && !u.body.card.danger
    && u.body.card.undoOf === (p.card && p.card.id), [u.statusCode, u.body]);
  const uc = await confirm('tg.owner', asCard(u, p));
  const t1 = (await tagRows(d.id)).find(r => Number(r.id) === Number(tag.id)) || {};
  ok('  Confirm: a tombstone (removed_at, removed_by), off tg.l3\'s list', uc.body.card && uc.body.card.status === 'done' && t1.removed_at && Number(t1.removed_by) === IDS['tg.owner']
    && !(await sharedIds('tg.l3')).includes(d.id), [resultOf(uc), t1]);
  // tag.remove's Undo: puts it back, the same row.
  const back = await undo('tg.owner', asCard(uc, p));
  const bc = await confirm('tg.owner', asCard(back, p));
  const t2 = (await tagRows(d.id)).find(r => Number(r.id) === Number(tag.id)) || {};
  ok('Undo of the untag: tag.add, the same tag back on their list', back.body.card && back.body.card.kind === 'tag.add' && bc.body.card && bc.body.card.status === 'done'
    && t2.removed_at == null && (await sharedIds('tg.l3')).includes(d.id), [back.body, resultOf(bc), t2]);
  // An untag by words.
  const r = await untagIt('tg.owner', d, { people: ['tg.l3'] }, { message: 'take tg.l3 off it' });
  ok('"take tg.l3 off it": a tag.remove card', r.card && r.card.kind === 'tag.remove' && rowOf(r.card, 'people').after === 'tg.l3', r.error || r.card);
  const rc = await confirm('tg.owner', r);
  ok('  Confirm: a tombstone; Opened / Not yet lists them no more', rc.body.card && rc.body.card.status === 'done' && (await liveUser(d.id, 'tg.l3')).length === 0
    && flat((await drawer('GET', `/api/ai/mathis-library?tags=${d.id}`, null, 'tg.owner')).body) === flat({ tags: [] }), resultOf(rc));
  const rnot = await untagIt('tg.owner', d, { people: ['tg.l3'] }, { message: 'take tg.l3 off it' });
  ok('  a manager untagging someone not tagged: told so, no card', !rnot.card && /tg\.l3 is not tagged on this file/.test(rnot.error || ''), rnot.error || rnot.card);
  // Its Undo, after the person can no longer read the file: nothing goes back.
  const ru = await undo('tg.owner', r);
  await setRolesNow('tg.l3', { paving: 'level2' });
  const ruc = await confirm('tg.owner', asCard(ru, r));
  ok('the untag\'s Undo once they cannot read the file: no tag goes back', ruc.body.card && (await liveUser(d.id, 'tg.l3')).length === 0, [ru.statusCode, resultOf(ruc)]);
  await setRolesNow('tg.l3', { paving: 'level3' });
  // 24 hours.
  const p2 = await tagIt('tg.owner', d, ['tg.l3']);
  await confirm('tg.owner', p2);
  if (p2.card) await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [p2.card.id]);
  const late = await undo('tg.owner', p2);
  ok('Undo after 24 hours: refused', late.statusCode === 409 && !(late.body.card && late.body.card.kind === 'tag.remove'), [late.statusCode, late.body.error]);

  // The tagged person takes themselves off.
  const me = await untagIt('tg.l3', d, { me: true }, { message: 'remove my tag' });
  ok('the person tagged: "remove my tag": a card, You', me.card && me.card.kind === 'tag.remove' && rowOf(me.card, 'people').after === 'You', me.error || me.card);
  const mec = await confirm('tg.l3', me);
  const mine = (await tagRows(d.id)).filter(x => Number(x.user_id) === IDS['tg.l3']).pop() || {};
  ok('  Confirm: their tag is a tombstone they made; they can still open the file', mec.body.card && mec.body.card.status === 'done' && Number(mine.removed_by) === IDS['tg.l3']
    && (await drawer('GET', `/api/ai/mathis-library?id=${d.id}`, null, 'tg.l3')).statusCode === 200, [resultOf(mec), mine]);
  const meAgain = await untagIt('tg.l3', d, { me: true }, { message: 'remove my tag' });
  ok('  again: "You are not tagged on this file."', !meAgain.card && (meAgain.error || '').startsWith(K.NOT_TAGGED_ME), meAgain.error || meAgain.card);
  // The drawer: Remove from my list, and its Undo.
  const dd = await paving3('Drawer Spec');
  await plantTag(dd.id, 'tg.l3', 'tg.owner');
  const rm = await drawer('POST', '/api/ai/mathis-library', { action: 'untag', id: dd.id }, 'tg.l3');
  ok('the drawer\'s Remove from my list: the same tombstone', rm.statusCode === 200 && rm.body.ok === true && (await liveUser(dd.id, 'tg.l3')).length === 0
    && Number(((await tagRows(dd.id))[0] || {}).removed_by) === IDS['tg.l3'], [rm.statusCode, rm.body]);
  const rb = await drawer('POST', '/api/ai/mathis-library', { action: 'untag_undo', id: dd.id }, 'tg.l3');
  ok('  its Undo: back on the list', rb.statusCode === 200 && (await sharedIds('tg.l3')).includes(dd.id), [rb.statusCode, rb.body]);
  const rx = await drawer('POST', '/api/ai/mathis-library', { action: 'untag_undo', id: dd.id }, 'tg.l2');
  ok('  another login\'s Undo of it: 404 (a file it cannot open)', rx.statusCode === 404, [rx.statusCode, rx.body]);
  const rn = await drawer('POST', '/api/ai/mathis-library', { action: 'untag', id: dd.id }, 'tg.l2');
  ok('  another login\'s Remove: 404, the tag untouched', rn.statusCode === 404 && (await liveUser(dd.id, 'tg.l3')).length === 1, [rn.statusCode, rn.body]);

  // Who may untag others: the tagger, the file's managers; anyone else takes off only tags they made.
  const m = await turf1('Untag Memo');
  await plantTag(m.id, 'tg.t1', 'tg.t2');
  const other = await untagIt('tg.t1b', m, { people: ['tg.t1'] }, { message: 'take tg.t1 off it' });
  const oc = await confirm('tg.t1b', other);
  ok('a reader who did not tag them and does not manage the file: a card, but the tag stays', other.card && oc.body.card && oc.body.card.status === 'done'
    && (await liveUser(m.id, 'tg.t1')).length === 1 && !/tg\.t1\b/.test(resultOf(oc).message || ''), [other.error, resultOf(oc)]);
  const mgr = await untagIt('tg.t3', m, { people: ['tg.t1'] }, { message: 'take tg.t1 off it' });
  const mc = await confirm('tg.t3', mgr);
  ok('  the file\'s manager: taken off', mc.body.card && mc.body.card.status === 'done' && (await liveUser(m.id, 'tg.t1')).length === 0, resultOf(mc));
}

async function limits() {
  section('The hour\'s limit counts the people a login asked to tag, kept in its own list: Undo of a big card, put-backs, and the same answer whoever can open the file');
  if (!T || !K) { ok('loaded', false, loadError && loadError.message); return; }
  const hour = async user => Number(((await q("SELECT COALESCE(sum(counted), 0)::int AS n FROM mathis_tag_changes WHERE company_code = $1 AND user_id = $2 AND created_at > NOW() - interval '1 hour'",
    [CO, IDS[user]]).catch(() => [{ n: -1 }]))[0] || {}).n);
  const plantHour = (user, n, docId) => q('INSERT INTO mathis_tag_changes (company_code, user_id, doc_id, counted) VALUES ($1, $2, $3, $4)', [CO, IDS[user], docId, n]).catch(() => {});

  // One card that tags sixteen, undone at once: taking tags off counts nothing.
  await age();
  const big = await paving3('Sixteen Spec');
  const p16 = await tagIt('tg.owner', big, SIXTEEN);
  const c16 = await confirm('tg.owner', p16);
  ok('a manager tags sixteen people on one card: done, sixteen counted', c16.body.card && c16.body.card.status === 'done' && (await liveFor(big.id)).length === 16
    && await hour('tg.owner') === 16, [resultOf(c16), await hour('tg.owner')]);
  const u16 = await undo('tg.owner', p16);
  const uc16 = await confirm('tg.owner', asCard(u16, p16));
  ok('  its Undo (take all sixteen off), confirmed at once: done, all sixteen off, nothing more counted', uc16.body.card && uc16.body.card.status === 'done'
    && (await liveFor(big.id)).length === 0 && await hour('tg.owner') === 16, [u16.statusCode, u16.body.error, resultOf(uc16), await hour('tg.owner')]);
  // Putting them back counts as tagging them: 16 + 16 is past 30, so nothing goes back.
  const b16 = await undo('tg.owner', asCard(uc16, p16));
  const bc16 = await confirm('tg.owner', asCard(b16, p16));
  ok('  then Undo of that (put all sixteen back): refused in words, no tag put back, nothing counted', bc16.body.card && bc16.body.card.status === 'refused'
    && (bc16.body.error || '').startsWith(T.TOO_MANY_CHANGES) && /No tag was put back\./.test(bc16.body.error || '') && (await liveFor(big.id)).length === 0
    && await hour('tg.owner') === 16, [b16.statusCode, bc16.body.error, await hour('tg.owner')]);

  // Tag, take off, put back: the put-back counts, so toggling never gets round the limit.
  await age();
  const tog = await paving3('Toggle Spec');
  const fifteen = SIXTEEN.slice(0, 15);
  const p15 = await tagIt('tg.owner', tog, fifteen);
  await confirm('tg.owner', p15);
  const u15 = await undo('tg.owner', p15);
  const uc15 = await confirm('tg.owner', asCard(u15, p15));
  const b15 = await undo('tg.owner', asCard(uc15, p15));
  const bc15 = await confirm('tg.owner', asCard(b15, p15));
  ok('fifteen tagged, taken off, put back: done, thirty counted (the put-back counts as the tags did)', bc15.body.card && bc15.body.card.status === 'done'
    && (await liveFor(tog.id)).length === 15 && await hour('tg.owner') === 30, [resultOf(bc15), bc15.body.error, await hour('tg.owner')]);
  const p31 = await tagIt('tg.owner', tog, [SIXTEEN[15]]);
  const c31 = await confirm('tg.owner', p31);
  ok('  the 31st in the hour: refused, not stored', c31.body.card && c31.body.card.status === 'refused' && (c31.body.error || '').startsWith(T.TOO_MANY_CHANGES)
    && (await liveUser(tog.id, SIXTEEN[15])).length === 0, [c31.statusCode, c31.body.error]);
  const self = await T.restoreTags(sql, await authzOf('tg.owner'), tog.id, [], [], {});
  ok('  a put-back with nothing to put back is not refused and counts nothing', self && !self.refused && await hour('tg.owner') === 30, self);

  // A login that is not told who can open the file: every person it names counts, stored or not, so whether
  // its next card is refused never says whether someone it named could open the file.
  const run3 = async (title, first) => {
    await age();
    const memo = await turf1(title);
    await plantHour('tg.t2', 28, memo.id);
    const out = [];
    for (const who of [first, 'tg.t1', 'tg.t1b']) {
      const p = await tagIt('tg.t2', memo, [who]);
      const c = await confirm('tg.t2', p);
      out.push([c.body.card && c.body.card.status, c.body.card && c.body.card.result && c.body.card.result.message, c.body.error || null]);
    }
    return { out, hour: await hour('tg.t2'), stored: (await liveFor(memo.id)).map(r => Number(r.user_id)) };
  };
  const a = await run3('Oracle Memo', 'tg.sales');   // a Turf sales login cannot open a level 1 memo
  const b = await run3('Oracle Memo', 'tg.t1c');     // a Turf level 1 can
  ok('a Turf level 2 (manages none of the files) at 28 in the hour: a card naming one who cannot open it, then one who can, then a third: done, done, refused',
    flat(a.out.map(x => x[0])) === flat(['done', 'done', 'refused']) && (a.out[2][2] || '').startsWith(T.TOO_MANY_CHANGES) && a.hour === 30, a);
  ok('  the same three answers, word for word, when the first one named can open it', flat(a.out) === flat(b.out) && b.hour === 30, [a.out, b.out]);
  ok('  and only the people who can open it were tagged', !a.stored.includes(IDS['tg.sales']) && a.stored.includes(IDS['tg.t1']) && b.stored.includes(IDS['tg.t1c']), [a.stored, b.stored]);
  // Fifty on a file: a manager is told; a login not told who can open it is never refused for it (the
  // answer would turn on who can), and nothing more is stored.
  await age();
  const fileFull = await turf1('Full Memo');
  await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
           SELECT 'tg.f' || lpad(g::text, 2, '0'), $1, 'x', 'level1', '{"turf":"level1"}', false FROM generate_series(1, 50) g`, [CO]);
  await q(`INSERT INTO mathis_library_tags (company_code, doc_id, user_id, tagged_by, tagged_by_name)
           SELECT $1, $2, u.id, $3, 'tg.t3' FROM users u WHERE u.company_code = $1 AND u.username ~ '^tg[.]f[0-9]{2}$'`, [CO, fileFull.id, IDS['tg.t3']]);
  const mf = await tagIt('tg.t3', fileFull, ['tg.t1']);
  const mfc = mf.card ? await confirm('tg.t3', mf) : null;
  const mfWords = mf.card ? mfc.body.error : mf.error;
  ok('a file with 50 tags: the file\'s manager is refused in words, nothing stored', (mfWords || '').startsWith(T.TOO_MANY_ON_FILE)
    && (await liveUser(fileFull.id, 'tg.t1')).length === 0, [mf.error, mfc && mfc.body]);
  const full = [];
  for (const who of ['tg.t1', 'tg.sales']) {
    const p = await tagIt('tg.t2', fileFull, [who]);
    const c = await confirm('tg.t2', p);
    full.push([c.body.card && c.body.card.status, resultOf(c).message, c.body.error || null]);
  }
  ok('  a Turf level 2 naming one who can open it, then one who cannot: done both times, the same words, nothing stored', flat(full[0]) === flat(full[1]) && full[0][0] === 'done'
    && (await liveFor(fileFull.id)).length === 50, [full, (await liveFor(fileFull.id)).length]);

  // A card cut off after its change reads the same whoever it named: done.
  const settle = async (title, who) => {
    await age();
    const memo = await turf1(title);
    const p = await tagIt('tg.t2', memo, [who]);
    if (!p.card) return { error: p.error };
    await q("UPDATE mathis_actions SET status = 'executing', attempts = 1, confirmed_at = NOW() - interval '1 hour' WHERE id = $1", [p.card.id]);
    const row = await actionRow(p.card.id);
    const item = (await itemRows(p.card.id))[0];
    const ctx = { sql, authz: await authzOf('tg.t2'), authorization: 'Bearer ' + TOKENS['tg.t2'] };
    const pre = await K.KINDS['tag.add'].preflight(ctx, row, item);
    const ran = pre.ok ? await K.KINDS['tag.add'].run(ctx, row, item, pre.current) : pre;
    const r = await call(actHandler, 'GET', `/api/ai/mathis-actions?id=${encodeURIComponent(p.card.id)}&thread=${p.thread}`, null, 'tg.t2');
    return { ran: ran.outcome, status: r.body && r.body.card && r.body.card.status, message: r.body && r.body.card && r.body.card.result && r.body.card.result.message };
  };
  const cant = await settle('Cut Memo', 'tg.sales');
  const can = await settle('Cut Memo', 'tg.t1');
  ok('a card stopped after its change (the store written, the card left executing): opened again, done, for one who cannot open the file',
    cant.ran === 'landed' && cant.status === 'done', cant);
  ok('  the same as for one who can', can.status === 'done' && cant.message === can.message, [cant, can]);
  ok('  K._test.refOf: the card and its item', K._test.refOf({ id: 'a1' }, { seq: 2 }) === 'tags:a1:2' && K._test.refOf(null, {}) === null);
}

async function removals() {
  section('Taking oneself off: never held to the hour, the same answer when sent twice, and Undo never puts back what someone else took off');
  if (!T) { ok('loaded', false); return; }
  await age();
  const d = await paving3('Removal Spec');
  // Thirty-one times off the list in an hour: never refused.
  let refusedAt = 0;
  for (let i = 1; i <= 31 && !refusedAt; i++) {
    await plantTag(d.id, 'tg.l3', 'tg.owner');
    const r = await drawer('POST', '/api/ai/mathis-library', { action: 'untag', id: d.id }, 'tg.l3');
    if (r.statusCode !== 200) refusedAt = i;
  }
  ok('Remove from my list thirty-one times in an hour: never refused', refusedAt === 0 && (await liveUser(d.id, 'tg.l3')).length === 0, refusedAt);
  // Sent again after it landed: the same answer.
  const d2 = await paving3('Removal Spec Two');
  await plantTag(d2.id, 'tg.l3', 'tg.owner');
  const r1 = await drawer('POST', '/api/ai/mathis-library', { action: 'untag', id: d2.id }, 'tg.l3');
  const r2 = await drawer('POST', '/api/ai/mathis-library', { action: 'untag', id: d2.id }, 'tg.l3');
  ok('Remove from my list sent twice (a retry after a timeout): the same answer, ok', r1.statusCode === 200 && r2.statusCode === 200 && r2.body.ok === true
    && Number(r2.body.id) === d2.id, [r2.statusCode, r2.body]);
  const back = await drawer('POST', '/api/ai/mathis-library', { action: 'untag_undo', id: d2.id }, 'tg.l3');
  ok('  and its Undo still puts it back', back.statusCode === 200 && (await liveUser(d2.id, 'tg.l3')).length === 1, [back.statusCode, back.body]);
  // Taken off by the file's manager in between.
  const d3 = await paving3('Removal Spec Three');
  await plantTag(d3.id, 'tg.l3', 'tg.owner');
  await T.untag(sql, await authzOf('tg.owner'), d3.id, { userIds: [IDS['tg.l3']], manages: true });
  const r3 = await drawer('POST', '/api/ai/mathis-library', { action: 'untag', id: d3.id }, 'tg.l3');
  ok('Remove from my list after the file\'s manager took the tag off: 409, in words', r3.statusCode === 409 && r3.body.error === T.TAKEN_OFF, [r3.statusCode, r3.body]);
  const u3 = await drawer('POST', '/api/ai/mathis-library', { action: 'untag_undo', id: d3.id }, 'tg.l3');
  ok('  Undo from the drawer: 409, in words, and the tag stays off', u3.statusCode === 409 && u3.body.error === T.TAKEN_OFF && (await liveUser(d3.id, 'tg.l3')).length === 0, [u3.statusCode, u3.body]);
  const never = await drawer('POST', '/api/ai/mathis-library', { action: 'untag', id: (await paving3('Removal Spec Never')).id }, 'tg.l3');
  ok('  a file it was never tagged on: 404', never.statusCode === 404, [never.statusCode, never.body]);
  // An older Remove of its own never undoes a later one by the file's manager.
  const d4 = await paving3('Removal Spec Four');
  await plantTag(d4.id, 'tg.l3', 'tg.owner');
  await drawer('POST', '/api/ai/mathis-library', { action: 'untag', id: d4.id }, 'tg.l3');
  await plantTag(d4.id, 'tg.l3', 'tg.owner');
  await T.untag(sql, await authzOf('tg.owner'), d4.id, { userIds: [IDS['tg.l3']], manages: true });
  const u4 = await drawer('POST', '/api/ai/mathis-library', { action: 'untag_undo', id: d4.id }, 'tg.l3');
  ok('took itself off, was tagged again, then the manager took it off: the drawer\'s Undo is 409 and the tag stays off', u4.statusCode === 409
    && (await liveUser(d4.id, 'tg.l3')).length === 0, [u4.statusCode, u4.body, (await tagRows(d4.id)).map(r => [r.removed_by, r.removed_at])]);
  // 24 hours.
  const d5 = await paving3('Removal Spec Five');
  await plantTag(d5.id, 'tg.l3', 'tg.owner');
  await drawer('POST', '/api/ai/mathis-library', { action: 'untag', id: d5.id }, 'tg.l3');
  await q("UPDATE mathis_library_tags SET removed_at = NOW() - interval '25 hours' WHERE doc_id = $1", [d5.id]);
  const u5 = await drawer('POST', '/api/ai/mathis-library', { action: 'untag_undo', id: d5.id }, 'tg.l3');
  ok('the drawer\'s Undo after 25 hours: 409, the tag stays off', u5.statusCode === 409 && (await liveUser(d5.id, 'tg.l3')).length === 0, [u5.statusCode, u5.body]);

  // A card that said "Only tags you made are taken off" keeps to it, even if its maker manages the file by Confirm.
  const m = await turf1('Promoted Memo');
  await plantTag(m.id, 'tg.t1', 'tg.t3');
  const p = await untagIt('tg.t2', m, { people: ['tg.t1'] }, { message: 'take tg.t1 off it' });
  ok('a Turf level 2 asks to take tg.t1 off: the card says only tags it made come off', p.card && /Only tags you made are taken off/.test(flat(p.card)), p.error || p.card);
  await setRolesNow('tg.t2', { turf: 'admin' });
  const c = await confirm('tg.t2', p);
  ok('  made a Turf admin before Confirm: done, and the tag tg.t3 made stays', c.body.card && c.body.card.status === 'done' && (await liveUser(m.id, 'tg.t1')).length === 1
    && /Tags you made/.test(resultOf(c).message || ''), [resultOf(c), (await liveUser(m.id, 'tg.t1')).length]);
  await setRolesNow('tg.t2', { turf: 'level2' });
}

async function edges() {
  section('Edges: a day\'s 200th lookup, crew names in another division, a narrower folder');
  if (!T) { ok('loaded', false); return; }
  const az = await authzOf('tg.t1');
  await T.lookUp(sql, az, ['tg.t2']);
  await q('UPDATE mathis_usage SET tag_lookups = 199 WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['tg.t1']]);
  const r = await T.lookUp(sql, az, ['tg.t2']);
  const n = await q('SELECT tag_lookups FROM mathis_usage WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['tg.t1']]);
  ok('199 lookups today, then one more name: found, and the day reads 200', r.byName && r.byName.get('tg.t2').length === 1 && Number(n[0].tag_lookups) === 200, [r.refused, n]);
  await q('UPDATE mathis_usage SET tag_lookups = 0 WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['tg.t1']]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1 AND user_id = $2', [CO, IDS['tg.p16']]).catch(() => {});
  const names = Array.from({ length: 200 }, (_, i) => `tg.zz${String(i + 1).padStart(3, '0')}`);
  const first = await T.lookUp(sql, await authzOf('tg.p16'), names);
  const n2 = await q('SELECT tag_lookups FROM mathis_usage WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['tg.p16']]);
  ok('  the day\'s first lookup, of exactly 200 names: answered (none found), and the day reads 200', first.byName && !first.refused && first.byName.size === 200
    && Number((n2[0] || {}).tag_lookups) === 200, [first.refused, n2]);
  // A crew name on the Turf list, typed by a login in Paving only.
  ok('rosterLinks: none for a Paving-only level 3 (the link is on the Turf crew list)', (await T.rosterLinks(sql, lib.libraryScope(await authzOf('tg.l3')))).size === 0);
  const pv = await paving3('Crew Spec');
  const crew = await tagIt('tg.l3', pv, ['Sample Person'], { message: 'tag Sample Person on it' });
  ok('  typing it: "No such person in your company."', !crew.card && (crew.error || '').startsWith(NO_SUCH), crew.error || crew.card);
  // A file in a folder narrower than the file's own sharing.
  const folder = Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
                                  VALUES ($1, NULL, $2, 'tg.owner', 'Narrow Folder', 'private', NULL, 'basic') RETURNING id`, [CO, IDS['tg.owner']]))[0].id);
  const inFolder = await paving3('Folder Spec', { folderId: folder });
  const fp = await tagIt('tg.owner', inFolder, ['tg.l3']);
  ok('a file in a folder only its owner can open: the manager is told why tg.l3 cannot open it, and no card', !fp.card
    && /tg\.l3 can't open this file at its current sharing \(Paving, level 3 and admins only; its folder is narrower\)\./.test(fp.error || ''), fp.error || fp.card);
  ok('  nothing stored', (await tagRows(inFolder.id)).length === 0);
}

async function fileLife() {
  section('The file: trashed, put back, purged; a login deleted');
  await age();
  const d = await paving3('Trash Spec');
  await plantTag(d.id, 'tg.l3', 'tg.owner');
  ok('listed before', (await sharedIds('tg.l3')).includes(d.id));
  const own = await authzOf('tg.owner');
  await lib.deleteDoc(sql, own, d.id, {});
  ok('trashed: not listed, not counted', !(await sharedIds('tg.l3')).includes(d.id) && (await shared('tg.l3')).tagged.every(x => x.id !== d.id));
  const tg = await tagIt('tg.owner', d, ['tg.l3']);
  ok('  and no tag can be put on it', !tg.card, tg.card);
  await lib.restoreDoc(sql, await authzOf('tg.padmin'), d.id);
  ok('put back: its tag comes back with it', (await sharedIds('tg.l3')).includes(d.id));
  await q('DELETE FROM mathis_library_docs WHERE id = $1', [d.id]);
  ok('purged: its tags go with it', (await tagRows(d.id)).length === 0);
  const g = await paving3('Gone Spec');
  await plantTag(g.id, 'tg.gone', 'tg.owner');
  await q('DELETE FROM users WHERE id = $1', [IDS['tg.gone']]);
  ok('a login deleted: its tags go with it', (await tagRows(g.id)).length === 0);
  // The one who tagged deleted: the file stays on the list, with no name and no note.
  const lf = await paving3('Left Spec');
  await plantTag(lf.id, 'tg.l3', 'tg.left', { note: 'Sample parting note' });
  const before = ((await shared('tg.l3')).tagged || []).find(x => x.id === lf.id) || {};
  await q('DELETE FROM users WHERE id = $1', [IDS['tg.left']]);
  const after = ((await shared('tg.l3')).tagged || []).find(x => x.id === lf.id);
  ok('the login that tagged deleted: the file stays listed, without its name or its note (it read "Shared by tg.left" before)', before.sharedBy === 'tg.left'
    && before.note === 'Sample parting note' && after && after.sharedBy === null && after.note === null && !/tg\.left|parting/.test(flat((await shared('tg.l3')).tagged)),
    [before.sharedBy, after]);
}

async function oldConsoles(ctx) {
  section('T8: old consoles at Cancel and Undo');
  await age();
  const d = await paving3('Old Tab Spec');
  const p = await tagIt('tg.owner', d, ['tg.l3']);
  if (p.card) await q("UPDATE mathis_actions SET status = 'interrupted', attempts = 1 WHERE id = $1", [p.card.id]);
  const cx = await cancel('tg.owner', p, OLD_CAPS);
  ok('Cancel of an interrupted tag card from a tab without \'tags\': OLD_TAGS, no card', cx.statusCode === 409 && cx.body.error === execute.OLD_TAGS && !cx.body.card, [cx.statusCode, cx.body]);
  const c = await confirm('tg.owner', p);
  ok('  the new console\'s Confirm settles it', c.body.card && c.body.card.status === 'done' && (await liveUser(d.id, 'tg.l3')).length === 1, [c.statusCode, c.body.card && c.body.card.status]);
  const u = await undo('tg.owner', p, OLD_CAPS);
  ok('Undo from a tab without \'tags\': OLD_TAGS, no card', u.statusCode === 409 && u.body.error === execute.OLD_TAGS && !u.body.card, [u.statusCode, u.body]);
  const un = await undo('tg.owner', p);
  ok('  a new console\'s Undo: the card', un.statusCode === 200 && un.body.card && un.body.card.kind === 'tag.remove', [un.statusCode, un.body.error]);
}

async function intentProbes() {
  section('T7: the intent probes');
  const g = (message, o = {}) => intent.gate(Object.assign({ message, renders: TAG_CONSOLE, threadOwned: true, shared: false, needs: null, fileCount: 1, records: [], hadFiles: false }, o));
  const adds = ['tag tg.l3 on it', 'tag tg.l3', 'please tag tg.l3 and tg.l2 on the spec', 'share this file with tg.l3', 'share this with tg.l3', 'share my rfq letter with tg.l3'];
  for (const m of adds) {
    const x = g(m);
    ok(`"${m}": the tag tools alone`, x.tags === true && x.tagKinds == null && !x.files && !x.places && !x.offer && !x.po && !x.save, x);
  }
  for (const m of ['tag Sample Person on it', 'tag Sample Person.', 'share it with Sample Person', 'tag Sample Person and tg.l3 on it']) {
    const x = g(m);
    ok(`"${m}" (a crew name of two words): the tag tools alone`, x.tags === true && !x.files && !x.offer && !x.po, x);
  }
  for (const m of ['untag tg.l3', 'untag Sample Person', 'take tg.l3 off it', 'remove my tag', 'take Sample Person\'s tag off it']) {
    const x = g(m);
    ok(`"${m}": the tag tools`, x.tags === true, x);
  }
  for (const m of ['tag truck 12 for service', 'share this with Paving, level 1 and up', 'share it with the whole company', 'share this conversation with tg.l3',
    'show me the tags', 'what does this file say', 'share this with Paving level 1 and up', 'share this with Turf managers', 'tag every truck on the list',
    'remove gravel from it', 'remove Pump Station from the list', 'take Sample Person off it']) {
    const x = g(m);
    ok(`"${m}": no tag tool`, !x.tags, x);
  }
  // The CRM's Tag field, a procurement row, a PO, a safety document: changes to those records, read as
  // they are on a console without 'tags' (not a file's tag, and nothing else taken away).
  const records = ['remove the tag from the Sample School opportunity', 'delete the tag on the Sample Co opportunity', 'remove tags from the CRM lead Sample Person',
    'remove the tag on the contact Sample Person', 'remove the tag from the Wire Mesh procurement row', 'delete the tag from the safety document',
    'remove the tags from the PO', 'untag the Sample School opportunity', 'take the tag off the Sample Co company', 'remove the tag', 'delete the tag'];
  for (const m of records) {
    for (const fileCount of [0, 1]) {
      const x = g(m, { fileCount });
      ok(`"${m}"${fileCount ? ' (a file attached)' : ''}: not a tag turn, read as on a console without 'tags'`, !x.tags
        && flat(x) === flat(intent.gate({ message: m, renders: CONSOLE, threadOwned: true, shared: false, needs: null, fileCount, records: [], hadFiles: false })), x);
    }
  }
  for (const m of ['remove the tag from it', 'remove the tag from the file', 'delete my tags', 'remove the tag for tg.l3', 'take my tag off this file', 'untag me', 'remove my tag from it']) {
    ok(`"${m}": the tag tools`, g(m).tags === true, g(m));
  }
  for (const m of adds.slice(0, 3)) {
    const x = g(m, { renders: CONSOLE });
    ok(`a console without 'tags', "${m}": read as before`, !x.tags && flat(x) === flat(intent.gate({ message: m, renders: CONSOLE, threadOwned: true, shared: false, needs: null, fileCount: 1, records: [], hadFiles: false })), x);
  }
  ok('a shared conversation: no tag tool', !g('tag tg.l3 on it', { shared: true }).tags);
  const needs = { kind: 'tag.add', card: { needs: { field: 'people', question: 'More than one person fits "tg.t". Which one?', choices: [{ label: 'tg.t1', value: 'tg.t1' }, { label: 'tg.t2', value: 'tg.t2' }] } } };
  const ans = g('tg.t1', { needs });
  ok('a button\'s answer to an open tag.add question reopens propose_tag_people alone', ans.tags === true && flat(ans.tagKinds) === flat(['tag.add']), ans);
  const ask = { kind: 'tag.add', card: { needs: { field: 'people', question: K.ASK_WHO, choices: [] } } };
  ok('  a typed username answering "Who do you want to tag on it?" too', g('tg.l3', { needs: ask }).tags === true);
  ok('  and a crew name of two words', g('Sample Person', { needs: ask }).tags === true);
  ok('  but not "never mind" or "what is this"', !g('never mind', { needs: ask }).tags && !g('what is this', { needs: ask }).tags);
  ok('  but not a sentence', !g('what is this', { needs: ask }).tags);

  section('T7 through the chat turn: the tools offered only to a console that claims \'tags\'; the count line and the done field');
  const askIt = async (body, user) => { sent.length = 0; callIndex = 0; return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all', turnId: turnId(), today: TODAY }, body), user); };
  const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
  const contextOf = () => flat(sent[0] && sent[0].messages);
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const thread = await newThread('tg.owner');
  await askIt({ message: 'tag tg.l3 on it', renders: TAG_CONSOLE, threadId: thread }, 'tg.owner');
  ok('"tag tg.l3 on it" from a console that claims \'tags\': propose_tag_people and propose_untag, nothing else', flat(offered()) === flat(['propose_tag_people', 'propose_untag']), offered());
  ok('  with the server\'s line about them', /Tag tools are offered on this turn/.test(contextOf()));
  await askIt({ message: 'tag tg.l3 on it', renders: CONSOLE, threadId: thread }, 'tg.owner');
  ok('  a console without \'tags\': not offered', !offered().some(n => /tag/.test(n)), offered());
  // An ambiguous name's button reopens the tool on the answer turn.
  const d = await turf1('Chat Memo');
  const t2 = await newThread('tg.t3');
  const amb = await propose('tg.t3', 'propose_tag_people', { file: { attached: 1 }, people: ['tg.t'] }, { message: 'tag tg.t on it', attachments: [att(d)], thread: t2 });
  await askIt({ message: 'tg.t1', renders: TAG_CONSOLE, threadId: t2 }, 'tg.t3');
  ok('the button\'s answer turn: propose_tag_people alone', amb.card && amb.card.status === 'needs' && flat(offered()) === flat(['propose_tag_people']), [amb.error, offered()]);
  // The count, for a tab that never reloads.
  const s = await paving3('Count Spec');
  await plantTag(s.id, 'tg.l3x', 'tg.owner', { note: 'Sample note words for later' });
  const r = await askIt({ message: 'hello', renders: TAG_CONSOLE }, 'tg.l3x');
  ok('a login with 1 file shared and not opened, on the console that claims \'tags\': the server\'s line, and done carries tagged: 1', /1 file was shared with you since you last looked: open the Library to see it\./.test(contextOf())
    && r.body && r.body.tagged === 1, [r.statusCode, r.body && r.body.tagged]);
  ok('  T(E)7: the note never reaches their model (a count only: no title, no note, no one\'s name)', !/Sample note words|Count Spec|tg\.owner/.test(flat(sent)), contextOf().slice(-400));
  // Every widget claims 'library'; only the console with Shared with me claims 'tags'.
  const rc = await askIt({ message: 'hello', renders: CONSOLE }, 'tg.l3x');
  ok('  a console that claims \'library\' but not \'tags\' (a tab from before): no line, no field', !/shared with you since you last looked/.test(contextOf())
    && rc.body && rc.statusCode === 200 && !('tagged' in rc.body), [rc.statusCode, rc.body && rc.body.tagged]);
  const PANEL = ['query', 'library', 'open', 'preview', 'action', 'multi', 'browse', 'plans', 'compare'];
  const rp = await askIt({ message: 'what jobs are open?', renders: PANEL, division: 'paving' }, 'tg.l3x');
  ok('  the floating panel on a division page (it claims \'library\', and has no Library to open): no line, no field', !/shared with you since you last looked|open the Library/.test(contextOf())
    && rp.body && rp.statusCode === 200 && !('tagged' in rp.body), [rp.statusCode, rp.body && rp.body.tagged, contextOf().slice(-300)]);
  const r0 = await askIt({ message: 'hello', renders: TAG_CONSOLE }, 'tg.pv1');
  ok('  a login with none: no line, no field', !/shared with you since you last looked/.test(contextOf()) && r0.body && !('tagged' in r0.body), [r0.statusCode, r0.body && r0.body.tagged]);
  script = null;
}

async function planTurnNote() {
  section('T(E)7 through the chat turn: a plan set read earlier on the same turn drops the dollar amounts from the note');
  const askIt = async (body, user) => { sent.length = 0; callIndex = 0; return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all', turnId: turnId(), today: TODAY }, body), user); };
  const d = await paving3('Plan Note Spec');
  const note = 'about $1,200 for the base, see sheet 3';
  const run = async (first) => {
    const thread = await newThread('tg.owner');
    script = (body, i) => (i === 0 && first ? { tools: [first], stop: 'tool_use' }
      : i <= (first ? 1 : 0) ? { tools: [{ name: 'propose_tag_people', input: { file: { title: 'Plan Note Spec' }, people: ['tg.l3'], note } }], stop: 'tool_use' }
        : { text: 'Noted.', stop: 'end_turn' });
    await askIt({ message: `tag tg.l3 on Plan Note Spec with the note ${note}`, renders: TAG_CONSOLE.concat(['plans']), threadId: thread }, 'tg.owner');
    const offered = (sent[0] && sent[0].tools || []).map(t => t.name);
    const rows = await q("SELECT id, card FROM mathis_actions WHERE company_code = $1 AND thread_id = $2 AND kind = 'tag.add'", [CO, thread]);
    script = null;
    return { offered, card: rows[0] && rows[0].card, id: rows[0] && rows[0].id };
  };
  const plain = await run(null);
  ok('with no plan read: the card keeps the note as typed', plain.card && rowOf(plain.card, 'note').after === note, plain);
  const withPlan = await run({ name: 'plan_sets', input: {} });
  ok('plan_sets, then the tag card on the same turn: the amount is gone from the note', withPlan.offered.includes('plan_sets') && withPlan.card
    && !/\$|1,200/.test(rowOf(withPlan.card, 'note').after || '$') && /see sheet 3/.test(rowOf(withPlan.card, 'note').after || ''), withPlan);
}

async function counts() {
  section('The counts: taggedCount is the list\'s unseen entries, for five readers, before and after a markSeen');
  if (!T) { ok('loaded', false); return; }
  const readers = ['tg.l3', 'tg.owner', 'tg.t1', 'tg.t2', 'tg.l2'];
  const check = async when => {
    const out = [];
    for (const u of readers) {
      const az = await authzOf(u);
      const l = await T.taggedList(sql, az);
      const n = await T.taggedCount(sql, az);
      out.push([u, l.tagged.length, l.unseen, n, l.tagged.filter(x => !x.seen).length]);
    }
    ok(`${when}: the count equals the list's unseen entries for each`, out.every(([, , unseen, n, cnt]) => unseen === n && cnt === n), out);
    return out;
  };
  const d = await paving3('Count Spec Two');
  const m = await turf1('Count Memo');
  await plantTag(d.id, 'tg.l3', 'tg.owner');
  await plantTag(d.id, 'tg.l2', 'tg.owner');   // cannot open it: never counted
  await plantTag(m.id, 'tg.t1', 'tg.t3');
  await plantTag(m.id, 'tg.t2', 'tg.t3');
  await plantTag(m.id, 'tg.owner', 'tg.t3');
  const before = await check('before');
  for (const u of readers) await T.markSeen(sql, await authzOf(u), u === 'tg.l3' || u === 'tg.l2' ? d.id : m.id);
  const after = await check('after a markSeen each');
  ok('  each count went down by one where it was listed, and the one who cannot open it stays at 0', after.every((a, i) => (a[0] === 'tg.l2' ? a[3] === 0 && before[i][3] === 0 : a[3] === before[i][3] - 1)),
    [before, after]);
}

async function readerShape() {
  section('The reader shape: a tagged person is read with their whole access (bare currentAccess would read every file as closed)');
  if (!T) { ok('loaded', false); return; }
  const row = (await q(`SELECT u.*, c.allowed_divisions FROM users u JOIN companies c ON c.code = u.company_code WHERE u.id = $1`, [IDS['tg.l3']]))[0];
  const R = T.readerOf(row, CO);
  ok('readerOf: the access, the id, the company and the username', R.userId === IDS['tg.l3'] && R.companyCode === CO && R.username === 'tg.l3'
    && lib.libraryScope(R) && lib.libraryScope(R).tiers.paving === 'full', R);
  ok('  bare accessFromRow has no library scope at all', lib.libraryScope(auth.accessFromRow(row)) === null);
}

async function schemaPins() {
  section('Schema pins');
  const text = require('fs').readFileSync(root('neon-schema.sql'), 'utf8');
  const libStart = text.indexOf('CREATE TABLE IF NOT EXISTS mathis_library_docs');
  const lookups = text.indexOf('ADD COLUMN IF NOT EXISTS tag_lookups INTEGER NOT NULL DEFAULT 0;');
  ok('tag_lookups: one additive column on mathis_usage, outside (before) the library section', lookups > 0 && lookups < libStart
    && /ALTER TABLE mathis_usage\s+ADD COLUMN IF NOT EXISTS tag_lookups INTEGER NOT NULL DEFAULT 0;/.test(text));
  const tbl = text.indexOf('CREATE TABLE IF NOT EXISTS mathis_library_tags');
  const trash = text.indexOf('-- MATHIS LIBRARY TRASH');
  ok('mathis_library_tags sits before the trash block, with no CHECK', tbl > libStart && trash > 0 && tbl < trash
    && !/CHECK/.test(text.slice(tbl, text.indexOf(');', tbl))), [tbl, trash]);
  const cols = await q("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'mathis_library_tags' ORDER BY ordinal_position");
  ok('applied: its columns', flat(cols.map(c => c.column_name)) === flat(['id', 'company_code', 'doc_id', 'user_id', 'tagged_by', 'tagged_by_name', 'note', 'created_at',
    'seen_at', 'removed_at', 'removed_by']), cols);
  const idx = await q("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'mathis_library_tags'");
  ok('  one live tag per person per file, and the person\'s index', idx.some(i => /UNIQUE/.test(i.indexdef) && /\(doc_id, user_id\)/.test(i.indexdef) && /removed_at IS NULL/.test(i.indexdef))
    && idx.some(i => /\(company_code, user_id\)/.test(i.indexdef)), idx.map(i => i.indexdef));
  const led = text.indexOf('CREATE TABLE IF NOT EXISTS mathis_tag_changes');
  ok('mathis_tag_changes: its own table, before the library section (the library\'s statements stay the last ones), with no CHECK', led > 0 && led < libStart
    && !/CHECK/.test(text.slice(led, text.indexOf(');', led))), [led, libStart]);
  const lcols = await q("SELECT column_name FROM information_schema.columns WHERE table_name = 'mathis_tag_changes' ORDER BY ordinal_position");
  ok('  applied: its columns', flat(lcols.map(c => c.column_name)) === flat(['id', 'company_code', 'user_id', 'doc_id', 'counted', 'ref', 'created_at']), lcols);
  const lidx = await q("SELECT indexdef FROM pg_indexes WHERE tablename = 'mathis_tag_changes'");
  ok('  its indexes: the login\'s hour, and a card\'s attempt', lidx.some(i => /\(company_code, user_id, created_at\)/.test(i.indexdef)) && lidx.some(i => /\(ref\)/.test(i.indexdef)), lidx);
  const u = await q("SELECT data_type FROM information_schema.columns WHERE table_name = 'mathis_usage' AND column_name = 'tag_lookups'");
  // The sharing stack's people_lookups (the share form's name searches, a
  // day's count of its own) comes from its own section of the schema: the
  // tags never add it, never read it and never count toward it.
  const tagLookupsAt = text.indexOf('ADD COLUMN IF NOT EXISTS tag_lookups');
  const peopleAt = [...text.matchAll(/people_lookups/g)].map(m => m.index);
  const tagsSrc = require('fs').readFileSync(root('api/lib/mathis-tags.js'), 'utf8');
  const shareSrc = require('fs').readFileSync(root('api/lib/mathis-share.js'), 'utf8');
  const peopleCol = await q("SELECT data_type FROM information_schema.columns WHERE table_name = 'mathis_usage' AND column_name = 'people_lookups'");
  ok('  mathis_usage.tag_lookups is an integer; people_lookups is the sharing stack\'s alone (never in the tags\' schema or code)', u.length === 1 && u[0].data_type === 'integer'
    && tagLookupsAt > 0 && /tag_lookups/.test(tagsSrc) && !/people_lookups/.test(tagsSrc)
    && peopleAt.every(i => i < tagLookupsAt - 400) && text.slice(tagLookupsAt).indexOf('people_lookups') < 0
    && (peopleCol.length === 0 || (/people_lookups/.test(shareSrc) && peopleCol[0].data_type === 'integer')), [tagLookupsAt, peopleAt, peopleCol]);
}

(async () => {
  try {
    await setUp();
    const ctx = {};
    const steps = [guardBefore, guards, tagBasics, noWidening, status, drawerStatus, madeFiles, demoted, people, fromFiles, notes, atConfirm, untagging, limits, removals, edges,
      fileLife, oldConsoles, intentProbes, planTurnNote, counts, readerShape, schemaPins];
    for (const step of steps) {
      try { await step(ctx); } catch (e) { ok(`${step.name} ran to its end`, false, e && (e.stack || e.message)); }
    }
  } finally {
    await cleanUp().catch(e => console.error('cleanup failed:', e.message));
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
