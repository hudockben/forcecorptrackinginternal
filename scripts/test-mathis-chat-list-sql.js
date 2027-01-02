#!/usr/bin/env node
'use strict';
/**
 * Every chat in one list, with search (Mathis, part 2), end to end against a
 * real Postgres: the question endpoint (api/ai/mathis.js) with a stand-in
 * model, and the list, pins, Rename and search in api/ai/mathis-module.js,
 * over mathis_threads.title / title_by and the text index in neon-schema.sql.
 *
 * Run: node scripts/test-mathis-chat-list-sql.js
 *      PG_TEST_URL names the database (it must exist, owned by
 *      fct_test_user, with auth-schema.sql and neon-schema.sql loaded; this
 *      file applies both again, twice, as every deploy does). It makes and
 *      removes companies of its own (CLSA, CLSB) and refuses a database whose
 *      name lacks "test".
 *
 * What it holds the code to (the plan's part 2):
 *   - a chat's automatic title is made from the person's first question
 *     alone: an answer full of figures and an [Attached: …] line never reach
 *     the title model; a title with a figure, a failed call or one slower
 *     than its limit leaves no title (the list shows the question); it is
 *     written only on the live site (VERCEL_ENV=preview writes none, and
 *     makes no call), never over a Rename, and only for a new chat;
 *   - Rename: the owner's own chat only (anyone else's, or another
 *     company's, is the one 404), at most 80 characters, no figures ("42k"
 *     is refused with the words to underline), off on a preview;
 *   - the current page's list (?windows=1) has the small window's chats,
 *     each with its division while the login holds it, and they pin; an
 *     older page's list is as it was (page chats, the same fields);
 *   - "Show older" (?before=) pages through every chat, none missed and
 *     none twice, ties on the same time included;
 *   - a window chat carries on on the Mathis page with the page's reach;
 *   - search finds only the caller's own chats (never another person's or
 *     company's), a question always, an answer only while it is shown to
 *     them (one held after a level drop is neither matched nor quoted), at
 *     most 20, newest first, with a short snippet;
 *   - a chat renamed by its owner and shared is named for its reader by the
 *     first question they may see, never by the stored title;
 *   - a colleague's newer chats, or pins the owner keeps on other people's
 *     chats, never push the owner's own chats or pins out of their list; a
 *     search whose check of an answer fails matches no answer; a window
 *     chat is never shared, even by a crafted request; GET ?id says each
 *     message's division, so the small window knows a chat went on wider;
 *   - the text index is built concurrently before the schema runs
 *     (scripts/run-schema.js PREBUILT_INDEXES), the same index as the
 *     schema's line.
 *
 * Fixtures are invented (companies CLSA/CLSB, logins cl-*, Sample Field Job
 * A); nothing here reaches a model or the network.
 */

const fs   = require('fs');
const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-chat-list';
process.env.DATABASE_URL = 'postgres://chats:test@ep-chats-test.us-east-2.aws.neon.tech/neondb';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
delete process.env.VERCEL_ENV;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}
const section = name => console.log(`\n${name}`);
async function part(name, fn) {
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e)); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── The stand-in model: the answer streams; the title call answers apart ───
const sdkPath = require.resolve('@anthropic-ai/sdk');
const TITLE_MODEL = 'claude-haiku-5-5';
const answerCalls = [];
const titleCalls = [];
let answerText = 'Sample answer.';
let titleReply = null;         // body => Promise<message>; default: a plain title
let onAnswer = null;           // awaited before the answer streams
function* eventsFor(text) {
  yield { type: 'message_start', message: {} };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: (body, opts) => {
      const b = JSON.parse(JSON.stringify(body));
      if (b.model === TITLE_MODEL) {
        titleCalls.push({ body: b, opts: opts ? { maxRetries: opts.maxRetries, timeout: opts.timeout } : null });
        return titleReply ? titleReply(b) : Promise.resolve({ content: [{ type: 'text', text: 'Paving jobs behind schedule' }] });
      }
      answerCalls.push(b);
      return (async () => {
        if (onAnswer) await onAnswer(b);
        const gen = eventsFor(answerText);
        return { [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) };
      })();
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

// ── The real driver with only its HTTP hop answered by the local Postgres ───
const realNeon = require('@neondatabase/serverless');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
let title_ = null;
try { title_ = require(root('api/lib/mathis-title.js')); } catch { title_ = null; }
let words_ = null;
try { words_ = require(root('api/lib/mathis-words.js')); } catch { words_ = null; }
const share = require(root('api/lib/mathis-share.js'));
const askHandler = require(root('api/ai/mathis.js'));
const moduleHandler = require(root('api/ai/mathis-module.js'));

const CO = 'CLSA', CO2 = 'CLSB';
const NOT_AVAILABLE_BODY = JSON.stringify({ error: 'This conversation isn\'t available.' });

const REAL = { error: console.error, log: console.log };
async function quiet(fn) {
  const was = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = was; }
}
function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, flushHeaders() {},
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}

(async () => {
  const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_chat_list_test';
  const dbName = (URL_.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pgc = new Client({ connectionString: URL_ });
  await pgc.connect();
  const q = (text, values) => pgc.query(text, values).then(r => r.rows);

  const LOG = [];   // { text, params } of every statement the endpoints ran
  const LEVELS = { ReadUncommitted: 'READ UNCOMMITTED', ReadCommitted: 'READ COMMITTED', RepeatableRead: 'REPEATABLE READ', Serializable: 'SERIALIZABLE' };
  const neonRows = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    if (Array.isArray(batch.queries)) {
      for (const x of batch.queries) LOG.push({ text: x.query, params: x.params || [] });
      const hd = init.headers || {};
      const asked = typeof hd.get === 'function' ? hd.get('Neon-Batch-Isolation-Level') : hd['Neon-Batch-Isolation-Level'];
      const tx = new Client({ connectionString: URL_ });
      await tx.connect();
      try {
        await tx.query(LEVELS[asked] ? `BEGIN ISOLATION LEVEL ${LEVELS[asked]}` : 'BEGIN');
        const results = [];
        for (const x of batch.queries) results.push(neonRows(await tx.query({ text: x.query, values: x.params, ...RAW })));
        await tx.query('COMMIT');
        return new Response(JSON.stringify({ results }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } catch (e) {
        await tx.query('ROLLBACK').catch(() => {});
        return new Response(JSON.stringify({ message: e.message, code: e.code }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      } finally { await tx.end().catch(() => {}); }
    }
    const { query, params } = batch;
    LOG.push({ text: query, params: params || [] });
    let body, status = 200;
    try { body = JSON.stringify(neonRows(await pgc.query({ text: query, values: params, ...RAW }))); }
    catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const nsql = realNeon.neon(process.env.DATABASE_URL);

  const U = {};
  async function call(who, { method = 'GET', query = {}, body } = {}) {
    const res = fakeRes();
    await quiet(() => moduleHandler({ method, headers: who ? { authorization: `Bearer ${who.token}` } : {}, query, body }, res));
    return res;
  }
  const list = async (who, query = { windows: '1' }) => call(who, { query });
  const rename = (who, id, title) => call(who, { method: 'POST', body: { action: 'rename', id, title } });
  const search = (who, words) => call(who, { query: { search: words } });
  async function ask(who, message, { threadId = null, division = 'all' } = {}) {
    const res = fakeRes();
    const body = { message, division, renders: ['query'] };
    if (threadId) body.threadId = threadId;
    await quiet(() => askHandler({ method: 'POST', query: {}, body, headers: { authorization: 'Bearer ' + who.token, 'x-fct-page-rev': '99' } }, res));
    const all = res.chunks.join('') + JSON.stringify(res.body || {});
    return { status: res.statusCode, threadId: Number(((/"threadId":(\d+)/.exec(all)) || [])[1]) || threadId, all };
  }
  const threadRow = async id => (await q('SELECT id, division, title, title_by, updated_at FROM mathis_threads WHERE id = $1', [id]))[0] || null;
  const setRoles = (who, roles) => q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), who.id]);

  async function cleanUp() {
    for (const co of [CO, CO2]) {
      await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [co]).catch(() => {});
      await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [co]).catch(() => {});
      await q('DELETE FROM mathis_threads WHERE company_code = $1', [co]).catch(() => {});
      await q('DELETE FROM mathis_usage WHERE company_code = $1', [co]).catch(() => {});
      await q('DELETE FROM mathis_gaps WHERE company_code = $1', [co]).catch(() => {});
      await q('DELETE FROM users WHERE company_code = $1', [co]).catch(() => {});
      await q('DELETE FROM companies WHERE code = $1', [co]).catch(() => {});
    }
  }

  // A chat as the question endpoint leaves one, with its own time.
  let clock = 0;
  const T0 = Date.UTC(2026, 10, 1);
  async function mkChat(who, company, { division = 'all', question = 'Sample question', answer = 'Sample answer.', at = null } = {}) {
    const when = new Date(at != null ? at : T0 + (++clock) * 60000).toISOString();
    const t = await q(`INSERT INTO mathis_threads (company_code, user_id, division, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $4) RETURNING id`, [company, who.id, division, when]);
    const id = Number(t[0].id);
    await q("INSERT INTO mathis_messages (thread_id, role, content, division) VALUES ($1, 'user', $2, $3), ($1, 'assistant', $4, $3)",
      [id, question, division, answer]);
    return id;
  }
  const authzOf = (who, roles) => ({ userId: who.id, companyCode: who.co, role: 'level3', divisionRoles: roles, allowedDivisions: ['turf', 'paving', 'quarry'], isPlatformAdmin: false });
  const ver = m => ({ m, ref: 'ver', key: 'ver:1' });

  try {
    // ── The schema ─────────────────────────────────────────────────────────
    section('The schema, the way every deploy applies it');
    await part('schema', async () => {
      const text = fs.readFileSync(root('neon-schema.sql'), 'utf8');
      const statementsIn = file => fs.readFileSync(root(file), 'utf8')
        .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(s => s.trim()).filter(Boolean);
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      const mine = all.filter(s => /mathis_threads ADD COLUMN IF NOT EXISTS title|idx_mathis_messages_fts/.test(s));
      assert('three statements: title, title_by and the text index, each IF NOT EXISTS',
        mine.length === 3 && /^ALTER TABLE mathis_threads ADD COLUMN IF NOT EXISTS title TEXT$/.test(mine[0])
          && /^ALTER TABLE mathis_threads ADD COLUMN IF NOT EXISTS title_by TEXT$/.test(mine[1])
          && /^CREATE INDEX IF NOT EXISTS idx_mathis_messages_fts\s+ON mathis_messages USING GIN \(to_tsvector\('english', content\)\)$/.test(mine[2]),
        mine.join(' | '));
      assert('…additive: no CHECK list of values, no DROP, no DO block', mine.every(s => !/\bCHECK\b|\bDROP\b|\$\$|^\s*DO\b/i.test(s)));
      const from = text.indexOf('-- A chat\'s title (Mathis, part 2)'), to = text.indexOf('(to_tsvector(\'english\', content));');
      assert('…and no semicolon in their comments (the deploy splits on every one)', from > 0 && to > from
        && (text.slice(from, to + 40).match(/;/g) || []).length === 3, from > 0 && to > from ? text.slice(from, to + 40).match(/;/g) : 'not found');
      const marker = text.indexOf('New statements go ABOVE this point');
      const library = text.indexOf('MATHIS LIBRARY');
      assert('…above the "New statements go ABOVE this point" marker and the library block',
        ['ADD COLUMN IF NOT EXISTS title TEXT', 'ADD COLUMN IF NOT EXISTS title_by TEXT', 'idx_mathis_messages_fts'].every(s => {
          const at = text.indexOf(s);
          return at > 0 && at < marker && at < library;
        }));
      let error = null;
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) {
          try { await pgc.query(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; }
        }
      }
      assert('auth-schema.sql then neon-schema.sql apply twice more, cleanly', !error, error);
      const cols = await q("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'mathis_threads' AND column_name IN ('title', 'title_by') ORDER BY column_name");
      assert('mathis_threads has title and title_by, both text', JSON.stringify(cols.map(c => `${c.column_name}:${c.data_type}`)) === '["title:text","title_by:text"]', cols);
      const idx = await q("SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_mathis_messages_fts'");
      assert('the text index is a GIN index over the English words of each message', idx.length === 1 && /USING gin \(to_tsvector\('english'::regconfig, content\)\)/.test(idx[0].indexdef), idx);
      // Built on a table with every message in it, the schema's plain CREATE
      // INDEX would hold the chats' writes for as long as it takes: the deploy
      // builds it concurrently first, and the schema's line then finds it.
      const rs = require(root('scripts/run-schema.js'));
      const pre = (rs.PREBUILT_INDEXES || []).find(x => x.name === 'idx_mathis_messages_fts');
      assert('the deploy builds it concurrently first (run-schema.js PREBUILT_INDEXES), the same index as the schema\'s line',
        pre && pre.table === 'mathis_messages' && pre.create.replace(/\s+/g, ' ') === mine[2].replace(/\s+/g, ' ').replace('CREATE INDEX IF NOT EXISTS', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS'),
        pre);
    });

    await cleanUp();
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Chats A', '{turf,paving,quarry}'), ($2, 'Chats B', '{turf,paving}')", [CO, CO2]);
    const mkUser = async (key, company, username, roles, role = 'level3') => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
        VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [username, company, role, JSON.stringify(roles)]);
      const id = Number(r[0].id);
      U[key] = { id, co: company, roles, token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
    };
    const OWNER_ROLES = { turf: 'level3', paving: 'level3', quarry: 'level3' };
    await mkUser('owner', CO, 'cl-owner', OWNER_ROLES);
    await mkUser('other', CO, 'cl-other', { turf: 'level1' }, 'level1');
    await mkUser('far', CO2, 'cl-far', { turf: 'admin', paving: 'admin' }, 'admin');
    await mkUser('pager', CO, 'cl-pager', { turf: 'level2' }, 'level2');

    // ── The automatic title ────────────────────────────────────────────────
    section('A new chat\'s title: made from the first question alone, on the live site only');
    await part('title', async () => {
      assert('api/lib/mathis-title.js is there', Boolean(title_ && typeof title_.autoTitle === 'function'));
      if (!title_) return;
      const FIGURES = 'Paving placed 4,200 tons at $38.50 a ton on Sample Field Job A; it is 42% complete, 6 days behind.';
      const QUESTION = 'Which paving jobs are behind schedule?';
      answerText = FIGURES;
      titleReply = null;
      answerCalls.length = 0; titleCalls.length = 0;
      process.env.VERCEL_ENV = 'production';
      let r;
      try { r = await ask(U.owner, `${QUESTION}\n[Attached: Sample Plan Sheet A]`); }
      finally { delete process.env.VERCEL_ENV; }
      assert('the question was answered and stored in a new chat', r.threadId > 0 && answerCalls.length === 1, r.all.slice(0, 300));
      assert('one title call, to the small model', titleCalls.length === 1 && titleCalls[0].body.model === TITLE_MODEL, titleCalls.map(c => c.body.model));
      const tb = titleCalls[0] ? titleCalls[0].body : {};
      assert('…given one message: the question as typed, with its [Attached: …] line taken out',
        Array.isArray(tb.messages) && tb.messages.length === 1 && tb.messages[0].role === 'user' && tb.messages[0].content === QUESTION, tb.messages);
      const sentText = JSON.stringify(tb);
      assert('…and nothing of the answer, its figures or the attachment reaches it',
        !/4,200|38\.50|42%|Sample Field Job A|Sample Plan Sheet A|Attached/.test(sentText), sentText.slice(0, 400));
      assert('…no tools, no streaming, no thinking, no retries, its own two-second limit',
        !tb.tools && !tb.stream && !tb.thinking && titleCalls[0].opts && titleCalls[0].opts.maxRetries === 0 && titleCalls[0].opts.timeout === 2000,
        [Object.keys(tb), titleCalls[0] && titleCalls[0].opts]);
      const row = await threadRow(r.threadId);
      assert('the title is written, marked auto', row && row.title === 'Paving jobs behind schedule' && row.title_by === 'auto', row);
      const stored = await q("SELECT content FROM mathis_messages WHERE thread_id = $1 AND role = 'user'", [r.threadId]);
      assert('(the stored question keeps its attachment line: only the title call goes without it)', stored.length === 1 && /\[Attached: Sample Plan Sheet A\]/.test(stored[0].content), stored);
      const l = await list(U.owner);
      const it = (l.body.threads || []).find(t => t.id === r.threadId);
      assert('the owner\'s list shows it', it && it.title === 'Paving jobs behind schedule', it);

      // A title that names a figure is not kept: the list shows the question.
      answerCalls.length = 0; titleCalls.length = 0;
      titleReply = () => Promise.resolve({ content: [{ type: 'text', text: 'Paving at 42k tons' }] });
      process.env.VERCEL_ENV = 'production';
      try { r = await ask(U.owner, 'How much stone went down on the paving jobs?'); }
      finally { delete process.env.VERCEL_ENV; }
      let row2 = await threadRow(r.threadId);
      assert('a title holding a figure ("42k") is not written', titleCalls.length === 1 && row2 && row2.title === null, row2);
      const l2 = await list(U.owner);
      assert('…and the list names the chat by its question', ((l2.body.threads || []).find(t => t.id === r.threadId) || {}).title === 'How much stone went down on the paving jobs?');

      // A failed call, and one slower than its limit: no title, the answer stands.
      titleReply = () => Promise.reject(new Error('overloaded'));
      process.env.VERCEL_ENV = 'production';
      try { r = await ask(U.owner, 'Turf crew questions'); }
      finally { delete process.env.VERCEL_ENV; }
      row2 = await threadRow(r.threadId);
      const kept = await q('SELECT count(*)::int AS n FROM mathis_messages WHERE thread_id = $1', [r.threadId]);
      assert('a failed title call: no title, and the turn is stored all the same', row2 && row2.title === null && kept[0].n === 2, [row2, kept]);
      const was = title_.LIMITS.ms;
      title_.LIMITS.ms = 200;
      titleReply = () => new Promise(res => setTimeout(() => res({ content: [{ type: 'text', text: 'Far too late' }] }), 6000));
      process.env.VERCEL_ENV = 'production';
      const t0 = Date.now();
      try { r = await ask(U.owner, 'Quarry loads question'); }
      finally { delete process.env.VERCEL_ENV; title_.LIMITS.ms = was; }
      const took = Date.now() - t0;
      row2 = await threadRow(r.threadId);
      assert('a title slower than its limit: none, and the answer did not wait for it', row2 && row2.title === null && took < 5000, [row2, took]);

      // Only a new chat: carrying one on makes no title call.
      titleReply = null;
      titleCalls.length = 0;
      process.env.VERCEL_ENV = 'production';
      try { await ask(U.owner, 'And the turf jobs?', { threadId: r.threadId }); }
      finally { delete process.env.VERCEL_ENV; }
      assert('a later question in the same chat makes no title call', titleCalls.length === 0, titleCalls.length);

      // A Rename made while the title is on its way stands.
      titleCalls.length = 0;
      onAnswer = async () => {
        const newest = await q('SELECT id FROM mathis_threads WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [U.owner.id]);
        await q("UPDATE mathis_threads SET title = 'Kept name', title_by = 'person' WHERE id = $1", [newest[0].id]);
      };
      process.env.VERCEL_ENV = 'production';
      try { r = await ask(U.owner, 'Scheduler question for the week'); }
      finally { delete process.env.VERCEL_ENV; onAnswer = null; }
      row2 = await threadRow(r.threadId);
      assert('a title the person gave meanwhile is never written over', titleCalls.length === 1 && row2 && row2.title === 'Kept name' && row2.title_by === 'person', row2);

      // A preview, and a local run: no call, no title.
      for (const env of ['preview', 'development', null]) {
        titleCalls.length = 0;
        if (env) process.env.VERCEL_ENV = env; else delete process.env.VERCEL_ENV;
        try { r = await ask(U.owner, 'Paving crew question'); }
        finally { delete process.env.VERCEL_ENV; }
        row2 = await threadRow(r.threadId);
        assert(`VERCEL_ENV=${env || '(unset)'}: no title call and no title written`, titleCalls.length === 0 && row2 && row2.title === null && row2.title_by === null, [titleCalls.length, row2]);
      }
      answerText = 'Sample answer.';
      titleReply = null;
    });

    // ── Rename ─────────────────────────────────────────────────────────────
    section('Rename: the owner\'s own chat, 80 characters, no figures, off on a preview');
    await part('rename', async () => {
      const mine = await mkChat(U.owner, CO, { question: 'First question about turf' });
      const win = await mkChat(U.owner, CO, { division: 'paving', question: 'A paving window question' });
      const theirs = await mkChat(U.other, CO, { question: 'Someone else\'s question' });
      const farOff = await mkChat(U.far, CO2, { question: 'Another company\'s question' });
      const before = await threadRow(mine);
      const ok1 = await rename(U.owner, mine, '  Turf   crew\nquestions  ');
      assert('renaming one\'s own chat: 200 { ok, id, title }, spaces folded',
        ok1.statusCode === 200 && JSON.stringify(ok1.body) === JSON.stringify({ ok: true, id: mine, title: 'Turf crew questions' }), [ok1.statusCode, ok1.body]);
      const after = await threadRow(mine);
      assert('…stored, marked person, and the chat keeps its place in time', after.title === 'Turf crew questions' && after.title_by === 'person'
        && +new Date(after.updated_at) === +new Date(before.updated_at), after);
      const l = await list(U.owner);
      assert('…and the list shows it', ((l.body.threads || []).find(t => t.id === mine) || {}).title === 'Turf crew questions');
      const okWin = await rename(U.owner, win, 'Paving window notes');
      assert('a window chat renames too', okWin.statusCode === 200 && (await threadRow(win)).title === 'Paving window notes', okWin.body);

      const bad = await rename(U.owner, mine, 'Sample Field Job A at 42k');
      assert('"42k" is refused (400) with the words to underline and why', bad.statusCode === 400 && Array.isArray(bad.body.refused)
        && bad.body.refused.length === 1 && bad.body.refused[0].text === '42k' && bad.body.typed === 'Sample Field Job A at 42k'
        && bad.body.typed.slice(bad.body.refused[0].start, bad.body.refused[0].end) === '42k' && /number/i.test(bad.body.error), bad.body);
      for (const [label, t] of [['labour', 'Labour on the turf jobs'], ['a date', 'Paving next Monday'], ['a price', 'Stone price check'], ['a figure name', 'Running Qty on paving']]) {
        const r = await rename(U.owner, mine, t);
        assert(`…and so is ${label} ("${t}")`, r.statusCode === 400 && Array.isArray(r.body.refused) && r.body.refused.length >= 1, r.body);
      }
      const long = await rename(U.owner, mine, 'x'.repeat(81));
      const empty = await rename(U.owner, mine, '   ');
      const notText = await rename(U.owner, mine, 42);
      assert('81 characters, nothing, or not text: 400', long.statusCode === 400 && empty.statusCode === 400 && notText.statusCode === 400,
        [long.body, empty.body, notText.body]);
      assert('…and none of the refused ones changed it', (await threadRow(mine)).title === 'Turf crew questions');
      const exact = await rename(U.owner, mine, 'y'.repeat(80));
      assert('80 characters is fine', exact.statusCode === 200);
      await rename(U.owner, mine, 'Turf crew questions');

      const bodies = new Set();
      for (const [label, who, id] of [['another person\'s chat', U.owner, theirs], ['another company\'s', U.owner, farOff],
        ['one that does not exist', U.owner, theirs + 100000], ['the owner\'s own, by another person', U.other, mine],
        ['the owner\'s own, by another company\'s login', U.far, mine]]) {
        const r = await rename(who, id, 'Plain words');
        bodies.add(JSON.stringify(r.body));
        assert(`${label}: the one 404`, r.statusCode === 404 && JSON.stringify(r.body) === NOT_AVAILABLE_BODY, [r.statusCode, r.body]);
      }
      assert('…byte for byte the same', bodies.size === 1);
      assert('…and no title changed', (await threadRow(theirs)).title === null && (await threadRow(farOff)).title === null && (await threadRow(mine)).title === 'Turf crew questions');

      process.env.VERCEL_ENV = 'preview';
      let off, lp;
      try { off = await rename(U.owner, mine, 'Preview name'); lp = await list(U.owner); }
      finally { delete process.env.VERCEL_ENV; }
      assert('VERCEL_ENV=preview: Rename is off, in a sentence saying so (403), and nothing is written',
        off.statusCode === 403 && off.body.error === 'Renaming is off on this test copy.' && (await threadRow(mine)).title === 'Turf crew questions', off.body);
      assert('…and the preview\'s list says renaming is off there', lp.body.renaming === false);
      assert('the live list says it is on', (await list(U.owner)).body.renaming === true);
      await q('DELETE FROM mathis_threads WHERE user_id = ANY($1)', [[U.owner.id, U.other.id, U.far.id]]);
    });

    // ── Window chats in the list ───────────────────────────────────────────
    section('The small window\'s chats: listed with their division, and they pin');
    await part('windows', async () => {
      await setRoles(U.owner, OWNER_ROLES);
      const page = await mkChat(U.owner, CO, { question: 'A page question' });
      const paving = await mkChat(U.owner, CO, { division: 'paving', question: 'A paving window question' });
      const quarry = await mkChat(U.owner, CO, { division: 'quarry', question: 'A quarry window question' });
      const personal = await mkChat(U.owner, CO, { division: null, question: 'My own hours' });
      await setRoles(U.owner, { turf: 'level3', paving: 'level3' });   // the quarry is lost
      const old = await list(U.owner, {});
      const oldIds = (old.body.threads || []).map(t => t.id);
      assert('an older page\'s list (no ?windows) is as it was: the page\'s chats only, the same fields',
        JSON.stringify(oldIds) === JSON.stringify([page]) && old.body.threads.every(t => Object.keys(t).sort().join() === 'id,pinned,questions,title,updatedAt')
          && Object.keys(old.body).sort().join() === 'sharedUnseen,sharedWithMe,threads', old.body);
      const now = await list(U.owner);
      const by = id => (now.body.threads || []).find(t => t.id === id);
      assert('the current page\'s list has all four, newest first', JSON.stringify((now.body.threads || []).map(t => t.id)) === JSON.stringify([personal, quarry, paving, page]),
        (now.body.threads || []).map(t => t.id));
      assert('…the page\'s own chat with exactly its old fields', by(page) && Object.keys(by(page)).sort().join() === 'id,pinned,questions,title,updatedAt', by(page));
      assert('…a paving window chat says so, with Paving\'s short name', by(paving) && by(paving).window === true && by(paving).division === 'paving' && by(paving).tag === 'Paving', by(paving));
      assert('…one in a division the login no longer holds: no division named', by(quarry) && by(quarry).window === true && !('division' in by(quarry)) && !('tag' in by(quarry)), by(quarry));
      assert('…a personal page\'s chat: a window chat with no division', by(personal) && by(personal).window === true && !('tag' in by(personal)), by(personal));
      const p1 = await call(U.owner, { method: 'POST', body: { action: 'pin', id: paving } });
      const p2 = await call(U.owner, { method: 'POST', body: { action: 'pin', id: personal } });
      assert('a window chat pins (200), a personal one too', p1.statusCode === 200 && p1.body.pinned === true && p2.statusCode === 200, [p1.body, p2.body]);
      const pinned = await list(U.owner);
      assert('…and the list says so', pinned.body.threads.filter(t => t.pinned).map(t => t.id).sort().join() === [paving, personal].sort().join());
      const u1 = await call(U.owner, { method: 'POST', body: { action: 'unpin', id: paving } });
      assert('…and unpins', u1.statusCode === 200 && u1.body.pinned === false);
      const opened = await call(U.owner, { query: { id: String(paving) } });
      assert('GET ?id opens a window chat, with its division', opened.statusCode === 200 && opened.body.thread.division === 'paving' && opened.body.messages.length === 2, opened.body);
      const hers = await mkChat(U.other, CO, { division: 'turf', question: 'Their window question' });
      const theirPin = await call(U.owner, { method: 'POST', body: { action: 'pin', id: hers } });
      assert('another person\'s window chat is still the one 404', theirPin.statusCode === 404 && JSON.stringify(theirPin.body) === NOT_AVAILABLE_BODY);
      assert('…and never in the owner\'s list', !(await list(U.owner)).body.threads.some(t => t.id === hers));
      await setRoles(U.owner, OWNER_ROLES);
      await q('DELETE FROM mathis_threads WHERE user_id = ANY($1)', [[U.owner.id, U.other.id]]);
    });

    // ── A window chat carried on on the page ───────────────────────────────
    section('A window chat opened on the Mathis page carries on there');
    await part('carry on', async () => {
      answerText = 'Sample answer.';
      const w = await ask(U.owner, 'How are the paving crews?', { division: 'paving' });
      const before = await threadRow(w.threadId);
      assert('(a chat asked in the Paving window)', before && before.division === 'paving', before);
      answerCalls.length = 0;
      const p = await ask(U.owner, 'And across every division?', { threadId: w.threadId, division: 'all' });
      const msgs = await q('SELECT role, division FROM mathis_messages WHERE thread_id = $1 ORDER BY id', [w.threadId]);
      assert('asked on the page, it carries on in the same chat (its earlier turn replayed)', p.threadId === w.threadId && msgs.length === 4
        && answerCalls.length === 1 && JSON.stringify(answerCalls[0].messages).includes('How are the paving crews?'), [p.threadId, msgs.length]);
      assert('…the new turn with the page\'s reach (division all), the chat still the Paving window\'s',
        msgs[2].division === 'all' && msgs[3].division === 'all' && (await threadRow(w.threadId)).division === 'paving', msgs);
      const got = await call(U.owner, { query: { id: String(w.threadId) } });
      assert('GET ?id says each message\'s division, so the small window can tell the chat went on wider',
        got.statusCode === 200 && JSON.stringify((got.body.messages || []).map(m => m.division)) === JSON.stringify(['paving', 'paving', 'all', 'all']),
        got.body && (got.body.messages || []).map(m => [m.role, m.division]));
      await q('DELETE FROM mathis_threads WHERE user_id = $1', [U.owner.id]);
    });

    // ── Show older ─────────────────────────────────────────────────────────
    section('"Show older": every chat, none missed and none twice');
    await part('cursor', async () => {
      const ids = [];
      // 130 chats, page and window mixed; five share one time across the
      // first page's end, so the order falls back to the id.
      for (let i = 0; i < 130; i++) {
        const same = i >= 66 && i <= 74;
        ids.push(await mkChat(U.pager, CO, { division: i % 3 === 0 ? 'turf' : 'all', question: `Sample chat ${i}`, at: same ? T0 + 66 * 60000 : T0 + i * 60000 }));
      }
      const expected = (await q('SELECT id FROM mathis_threads WHERE user_id = $1 ORDER BY updated_at DESC, id DESC', [U.pager.id])).map(r => Number(r.id));
      const oldPin = ids[3];
      await call(U.pager, { method: 'POST', body: { action: 'pin', id: oldPin } });
      const seen = [];
      let page = await list(U.pager);
      const pages = [page];
      let guard = 0;
      while (page.body && page.body.older && guard++ < 10) {
        page = await list(U.pager, { windows: '1', before: page.body.older });
        pages.push(page);
      }
      for (const pg of pages) for (const t of pg.body.threads || []) seen.push(t.id);
      assert('three pages: 60 (and the older pinned one), 60, then 10 with no older',
        pages.length === 3 && pages[0].body.threads.length === 61 && pages[1].body.threads.length === 60 && pages[2].body.threads.length === 10
          && !pages[2].body.older, pages.map(p => [(p.body.threads || []).length, p.body.older]));
      const unique = [...new Set(seen)];
      assert('every chat is there, in the list\'s order, and only the pinned one twice',
        unique.length === 130 && seen.length === 131 && seen.filter(id => id === oldPin).length === 2
          && JSON.stringify(seen.filter((id, i) => !(id === oldPin && i < 61))) === JSON.stringify(expected), [unique.length, seen.length]);
      assert('…an older page has no sharing in it, only chats (and where the next starts)',
        Object.keys(pages[1].body).sort().join() === 'older,threads' && Object.keys(pages[2].body).join() === 'threads', Object.keys(pages[1].body));
      const bad = await list(U.pager, { windows: '1', before: 'not-a-cursor' });
      assert('a cursor that is not the list\'s own: 400', bad.statusCode === 400, bad.body);
      const foreign = await list(U.owner, { windows: '1', before: pages[0].body.older });
      assert('another login sent this one\'s cursor gets only its own chats (none here)', foreign.statusCode === 200 && foreign.body.threads.length === 0, foreign.body);
      const scoped = LOG.filter(s => /FROM mathis_threads t/.test(s.text) && /WITH newest AS/.test(s.text)).slice(-3);
      assert('every list read binds the caller\'s company and user', scoped.length === 3 && scoped.every(s => s.params.includes(CO) && s.params.some(p => Number(p) === U.pager.id || Number(p) === U.owner.id)));
      await q('DELETE FROM mathis_threads WHERE user_id = $1', [U.pager.id]);
    });

    // ── Other people's chats never crowd out the owner's ───────────────────
    section('A colleague\'s chats never take the owner\'s places in their list');
    await part('crowding', async () => {
      await q('DELETE FROM mathis_thread_marks WHERE company_code = $1', [CO]);
      await q('DELETE FROM mathis_threads WHERE user_id = ANY($1)', [[U.owner.id, U.other.id]]);
      const mine = await mkChat(U.owner, CO, { question: 'Owner question about the base stone' });
      for (let i = 0; i < 61; i++) await mkChat(U.other, CO, { question: `Colleague question ${i}` });
      const now = await list(U.owner);
      const old = await list(U.owner, {});
      assert('a colleague in the same company with 61 newer chats: the owner\'s own chat is still listed (the current page\'s list)',
        now.statusCode === 200 && JSON.stringify((now.body.threads || []).map(t => t.id)) === JSON.stringify([mine]), (now.body.threads || []).length);
      assert('…and an older page\'s list', old.statusCode === 200 && JSON.stringify((old.body.threads || []).map(t => t.id)) === JSON.stringify([mine]), (old.body.threads || []).length);
      await q('DELETE FROM mathis_threads WHERE user_id = ANY($1)', [[U.owner.id, U.other.id]]);

      // Pins the owner keeps on other people's chats: a shared chat they can
      // no longer see keeps its pin, uncounted, so it is back when they can
      // (mathis-share.js pinsNotCounted). Twenty of those never push the
      // owner's own older pinned chat off the list.
      const pinnedOld = await mkChat(U.owner, CO, { question: 'Old pinned owner chat', at: T0 - 86400000 * 30 });
      await q('INSERT INTO mathis_thread_marks (user_id, thread_id, company_code, pinned_at) VALUES ($1, $2, $3, $4)', [U.owner.id, pinnedOld, CO, new Date(T0 - 86400000).toISOString()]);
      for (let i = 0; i < 61; i++) await mkChat(U.owner, CO, { question: 'Newer owner chat ' + i });
      for (let i = 0; i < 20; i++) {
        const t = await mkChat(U.other, CO, { question: 'Colleague chat ' + i });
        await q('INSERT INTO mathis_thread_marks (user_id, thread_id, company_code, pinned_at) VALUES ($1, $2, $3, NOW())', [U.owner.id, t, CO]);
      }
      const pl = await list(U.owner);
      const row = (pl.body.threads || []).find(t => t.id === pinnedOld);
      assert('twenty pins the owner keeps on a colleague\'s chats: the owner\'s own old pinned chat is still listed, pinned',
        pl.statusCode === 200 && row && row.pinned === true, { n: (pl.body.threads || []).length, row });
      assert('…and none of the colleague\'s chats is', !(pl.body.threads || []).some(t => /Colleague chat/.test(t.title)));
      await q('DELETE FROM mathis_thread_marks WHERE company_code = $1', [CO]);
      await q('DELETE FROM mathis_threads WHERE user_id = ANY($1)', [[U.owner.id, U.other.id]]);

      // A window chat is listed and opened on the page now, but the page's
      // Share is for its own chats: a crafted request is the one 404.
      const w = await mkChat(U.owner, CO, { division: 'paving', question: 'A paving window question', answer: 'A paving window answer.' });
      await q('UPDATE mathis_threads SET turns = 1 WHERE id = $1', [w]);
      await q('UPDATE mathis_messages SET turn_no = 1 WHERE thread_id = $1', [w]);
      const r = await call(U.owner, { method: 'POST', body: { action: 'share', id: w, turns: 1, visibility: 'division', division: 'paving', minLevel: 'basic' } });
      const rows = await q('SELECT id FROM mathis_thread_shares WHERE thread_id = $1', [w]);
      assert('sharing a Paving window chat by a crafted request: the one 404, and no share written',
        r.statusCode === 404 && JSON.stringify(r.body) === NOT_AVAILABLE_BODY && rows.length === 0, { status: r.statusCode, body: r.body, rows: rows.length });
      await q('DELETE FROM mathis_threads WHERE user_id = $1', [U.owner.id]);
    });

    // ── Search ─────────────────────────────────────────────────────────────
    section('Search: the caller\'s own chats, a held answer never matched');
    await part('search', async () => {
      await setRoles(U.owner, OWNER_ROLES);
      const authz = authzOf(U.owner, OWNER_ROLES);
      // Written as the question endpoint writes a tracked turn.
      async function tracked(question, answer, keys = [], division = 'all') {
        const t = Number((await q('INSERT INTO mathis_threads (company_code, user_id, division, updated_at) VALUES ($1, $2, $3, $4) RETURNING id',
          [CO, U.owner.id, division, new Date(T0 + (++clock) * 60000).toISOString()]))[0].id);
        await quiet(() => share.writeTurn(nsql, { threadId: t, companyCode: CO, userId: U.owner.id, question, answer, division,
          attachmentIds: [], tracked: true, accessMark: share.accessMark(authz),
          records: [ver('q'), ver('a')].concat(keys.map(k => ({ m: 'a', ref: 'scan', key: k, detail: null }))) }));
        await q('UPDATE mathis_threads SET updated_at = $2 WHERE id = $1', [t, new Date(T0 + (++clock) * 60000).toISOString()]);
        return t;
      }
      const asked = await tracked('Where is the runway base at?', 'Turf has the base down on Sample Field Job A.');
      const answered = await tracked('What is left on Sample Field Job A?', 'The runway lighting is the last item for Turf Management.', ['n:turf']);
      const held = await tracked('What is in the yard?', 'Paving keeps the basalt stockpile by the north gate.', ['n:paving']);
      const both = await tracked('Where is the basalt going?', 'The basalt stockpile goes to Paving jobs first.', ['n:paving']);
      const win = await tracked('Runway crew for the window', 'Sample answer.', [], 'turf');
      const theirs = await mkChat(U.other, CO, { question: 'Runway questions of someone else', answer: 'Basalt stockpile elsewhere.' });
      const farOff = await mkChat(U.far, CO2, { question: 'Runway in another company', answer: 'Basalt stockpile there.' });

      const s1 = await search(U.owner, 'runway');
      const hitIds = (s1.body.hits || []).map(h => h.id);
      assert('"runway": the owner\'s three chats that mention it, newest first', s1.statusCode === 200
        && JSON.stringify(hitIds) === JSON.stringify([win, answered, asked]), [s1.statusCode, s1.body]);
      assert('…never another person\'s or another company\'s', !hitIds.includes(theirs) && !hitIds.includes(farOff));
      const h = id => (s1.body.hits || []).find(x => x.id === id) || {};
      assert('…each with its title, date and a snippet around the word, at most 160 characters',
        (s1.body.hits || []).every(x => typeof x.title === 'string' && x.updatedAt && typeof x.snippet === 'string' && x.snippet.length <= 160 && /runway/i.test(x.snippet)),
        s1.body.hits);
      assert('…a shown answer matches and is quoted', /runway lighting/i.test(h(answered).snippet) && h(answered).title === 'What is left on Sample Field Job A?', h(answered));
      assert('…a window chat says its division', h(win).window === true && h(win).division === 'turf' && h(win).tag === 'Turf', h(win));
      assert('…a hit never says which kind of message matched, or why', (s1.body.hits || []).every(x => Object.keys(x).every(k => ['id', 'title', 'updatedAt', 'snippet', 'window', 'division', 'tag'].includes(k))),
        (s1.body.hits || []).map(x => Object.keys(x)));

      const s2 = await search(U.owner, 'stockpile');
      assert('while the owner holds Paving, an answer naming it matches ("stockpile")', JSON.stringify((s2.body.hits || []).map(x => x.id)) === JSON.stringify([both, held]), s2.body);
      await setRoles(U.owner, { turf: 'level3', quarry: 'level3' });
      const s3 = await search(U.owner, 'stockpile');
      assert('after the owner loses Paving, the held answer is not matched at all', !(s3.body.hits || []).some(x => x.id === held || x.id === both), s3.body);
      const s4 = await search(U.owner, 'basalt');
      const b4 = (s4.body.hits || []).find(x => x.id === both);
      assert('…its chat still matches by its question, and the snippet is the question, never the held answer',
        b4 && b4.snippet === 'Where is the basalt going?' && !(s4.body.hits || []).some(x => x.id === held) && !JSON.stringify(s4.body).includes('stockpile'), s4.body);
      await setRoles(U.owner, OWNER_ROLES);
      // The check of whether an answer is shown fails (a read that errors):
      // the chat is not matched by its answer, and the answer is not quoted.
      const unsure = await tracked('Where did it go?', 'The zirconite went to the north stockpile.', ['n:turf']);
      const wasVerdict = share.ownerVerdict;
      share.ownerVerdict = async () => { throw new Error('a verdict read that fails'); };
      let sv;
      try { sv = await search(U.owner, 'zirconite'); } finally { share.ownerVerdict = wasVerdict; }
      assert('the check of an answer fails: no hit, and the answer never quoted',
        sv.statusCode === 200 && !(sv.body.hits || []).some(x => x.id === unsure) && !JSON.stringify(sv.body).includes('north stockpile'), sv.body);
      const sv2 = await search(U.owner, 'zirconite');
      assert('…and with the check working, it is found', (sv2.body.hits || []).some(x => x.id === unsure), sv2.body);

      for (let i = 0; i < 24; i++) await tracked(`Sample gravel question ${i}`, 'Sample answer.');
      const many = await search(U.owner, 'gravel');
      const manyTimes = (many.body.hits || []).map(x => Date.parse(x.updatedAt));
      assert('more than 20 chats match: 20, newest first', (many.body.hits || []).length === 20 && manyTimes.every((t, i) => i === 0 || manyTimes[i - 1] >= t), (many.body.hits || []).length);
      const short = await search(U.owner, 'r');
      const junk = await search(U.owner, '?!');
      assert('one letter, or no letters at all: 400 with a sentence', short.statusCode === 400 && junk.statusCode === 400 && /search/i.test(short.body.error), [short.body, junk.body]);
      const prefix = await search(U.owner, 'runw');
      assert('the last word may be the start of one ("runw")', (prefix.body.hits || []).length === 3, prefix.body);
      process.env.VERCEL_ENV = 'preview';
      let pv;
      try { pv = await search(U.owner, 'runway'); } finally { delete process.env.VERCEL_ENV; }
      assert('search reads, so it works on a preview too', pv.statusCode === 200 && (pv.body.hits || []).length === 3, pv.body);
      const other = await search(U.other, 'runway');
      assert('the other person finds only their own', JSON.stringify((other.body.hits || []).map(x => x.id)) === JSON.stringify([theirs]), other.body);
      const searches = LOG.filter(s => /to_tsquery/.test(s.text) || /m\.id = ANY/.test(s.text) && /first_question/.test(s.text));
      assert('every search statement binds the caller\'s company and user',
        searches.length > 5 && searches.every(s => /t\.company_code = \$\d+ AND t\.user_id = \$\d+/.test(s.text.replace(/\s+/g, ' ')) && s.params.some(p => p === CO || p === CO2)),
        searches.length);
      // Answers are written with marks since part 1b (bold, headings, lists;
      // a planted link or picture, a stray table): a hit quotes the plain
      // words Copy gives, never a mark or where a link points.
      const marked = await tracked('Sample infill question', '**Sample Field Job A** is behind on the infill.\n\n### Why\n'
        + '- The infill [delivery note](https://elsewhere.example/?q=secret) is late\n- ![a picture](https://elsewhere.example/p.png)\n\n'
        + '|Job|Infill|\n|---|---|\n|Sample Field Job A|late|\n\n1. Ask `Sample Supplier A` for a date', ['n:turf']);
      const sm = await search(U.owner, 'behind');
      const mk = (sm.body.hits || []).find(x => x.id === marked) || {};
      assert('an answer with marks is quoted as plain words: no asterisks, hashes, pipes, dash rows or list marks, a link and a picture as their words',
        mk.snippet === 'Sample Field Job A is behind on the infill. Why The infill delivery note is late a picture Job Infill Sample Field Job A late Ask Sample Supplier A for a date',
        mk);
      assert('…and never where a link or a picture points', !/elsewhere|https?:|\]\(/.test(JSON.stringify(sm.body)), sm.body);
      await q('DELETE FROM mathis_threads WHERE user_id = ANY($1)', [[U.owner.id, U.other.id, U.far.id]]);
    });

    // ── Shared views never use the stored title ────────────────────────────
    section('A renamed chat, shared: its reader sees the first question they may see');
    await part('shared title', async () => {
      await setRoles(U.owner, OWNER_ROLES);
      const authz = authzOf(U.owner, OWNER_ROLES);
      const t = Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, U.owner.id]))[0].id);
      const turn = (question, answer, keys) => quiet(() => share.writeTurn(nsql, { threadId: t, companyCode: CO, userId: U.owner.id, question, answer,
        division: 'all', attachmentIds: [], tracked: true, accessMark: share.accessMark(authz),
        records: [ver('q'), ver('a')].concat(keys.map(k => ({ m: 'a', ref: 'scan', key: k, detail: null }))) }));
      await turn('How is turf doing this season?', 'Turf Management is on track.', ['n:turf']);
      await turn('And the paving side?', 'Paving is behind on two sample jobs.', ['n:paving']);
      const r = await rename(U.owner, t, 'Paving behind on sample jobs');
      assert('(the owner renamed it after the paving turn)', r.statusCode === 200, r.body);
      const m = await q('SELECT max(id) AS id, max(turn_no) AS turns FROM mathis_messages WHERE thread_id = $1', [t]);
      const sh = await q(`INSERT INTO mathis_thread_shares (thread_id, company_code, owner_id, visibility, division, min_level, through_turn, through_message_id)
        VALUES ($1, $2, $3, 'company', NULL, 'basic', $4, $5) RETURNING id`, [t, CO, U.owner.id, Number(m[0].turns), Number(m[0].id)]);
      await q('INSERT INTO mathis_thread_people (share_id, thread_id, user_id, company_code) VALUES ($1, $2, $3, $4)', [sh[0].id, t, U.other.id, CO]);
      const theirList = await list(U.other);
      const row = ((theirList.body && theirList.body.sharedWithMe) || []).find(x => x.id === t);
      assert('"Shared with me": named by the first question, not the owner\'s title', row && row.title === 'How is turf doing this season?', theirList.body);
      const view = await call(U.other, { query: { shared: String(t) } });
      assert('the shared view: the same, and only the first pair (the reader holds no Paving)',
        view.statusCode === 200 && view.body.thread.title === 'How is turf doing this season?' && view.body.messages.length === 2
          && !JSON.stringify(view.body).includes('Paving behind'), view.body);
      const mineNow = await list(U.owner);
      assert('the owner\'s own list shows their title', ((mineNow.body.threads || []).find(x => x.id === t) || {}).title === 'Paving behind on sample jobs');
      await q('DELETE FROM mathis_threads WHERE user_id = $1', [U.owner.id]);
    });

    section('The no-figures check is one shared helper');
    await part('helper', async () => {
      assert('api/lib/mathis-words.js is there, with check()', Boolean(words_ && typeof words_.check === 'function'));
      if (!words_) return;
      const src = ['api/lib/mathis-title.js', 'api/ai/mathis-module.js'].map(f => fs.readFileSync(root(f), 'utf8'));
      assert('titles use it (the automatic one and Rename)', /require\('\.\/mathis-words'\)/.test(src[0]) && /words\.passes|words\.check/.test(src[0]));
      const PASS = ['Short answers first', 'I work long days', 'Turf crew questions', 'Payroll questions', 'space planning', 'May we talk',
        'Sample Supplier A deliveries', 'Which jobs start soon?', 'The second crew', 'The first crew', 'Sun on the turf fields', 'Sat in traffic',
        'Feedback on the decking', 'Monitor the crew', 'Taxi stand', 'Mar the finish', 'Wed the crews', 'ot ok'];
      const REFUSE = { 'I work 10-hour days': 'number', 'six inches of stone': 'number', '6-inch base': 'number', '¾ stone': 'number', '42k': 'number',
        'twenty-five loads': 'number', '４２ loads': 'number', '$5 a ton': 'money', 'Labour on the turf jobs': 'money', 'Over the bid': 'money',
        'IC entries': 'money', 'next Monday': 'date', 'Mondays': 'date', 'June deliveries': 'date', 'Running Qty': 'figure', '% complete': 'figure', '42% complete': 'number',
        'Plan / Day': 'figure', 'MU/Labor Hr': 'figure', 'SY/hr on paving': 'figure', 'Past Avg': 'figure', 'Pace': 'figure',
        'The third load': 'number', 'The hundredth ticket': 'number', 'Tue deliveries': 'date', 'next Fri': 'date', 'Thurs crew': 'date',
        'Sept deliveries': 'date', 'PTO requests': 'money', 'Rental returns': 'money', 'The quote for Sample Customer A': 'money',
        'OT on the paving crew': 'money', 'Tax on the stone': 'money', 'Discounts on stone': 'money', 'Fees for hauling': 'money',
        'The estimate for Sample Customer A': 'money', 'Income by division': 'money', 'Payables': 'money', 'Receivables': 'money', 'Surcharges': 'money' };
      const passBad = PASS.filter(t => !words_.check(t).ok);
      const refuseBad = Object.entries(REFUSE).filter(([t, kind]) => { const c = words_.check(t); return c.ok || !c.kinds.includes(kind); });
      assert('everyday words pass (a crew, long days, "May we talk", a supplier\'s name)', passBad.length === 0, passBad);
      assert('numbers (written or as digits, a unit joined or not), money words, days and dates, and the pages\' figure names are refused, each by its kind',
        refuseBad.length === 0, refuseBad.map(([t]) => [t, words_.check(t).kinds]));
      const c = words_.check('Sample Field Job A at $5 on Monday');
      assert('each refused span is given (start, end, the words), touching ones as one', c.refused.length === 2 && c.refused[0].text === '$5' && c.refused[1].text === 'Monday'
        && c.refused.every(r => 'Sample Field Job A at $5 on Monday'.slice(r.start, r.end) === r.text), c.refused);
    });
  } finally {
    await cleanUp().catch(() => {});
    await pgc.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
