#!/usr/bin/env node
'use strict';
/**
 * The turn ledger's write, end to end against a real Postgres (sharing,
 * PR 2): api/lib/mathis-share.js writeTurn and the question endpoint
 * (api/ai/mathis.js) that calls it, over the ledger columns and the
 * mathis_turn_sources table in neon-schema.sql.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-mathis-ledger-sql.js
 *      The database must exist (owned by fct_test_user) with auth-schema.sql
 *      and neon-schema.sql loaded; this file applies both to it twice more,
 *      the way every deploy does. It makes and removes two companies of its
 *      own (LDGA, LDGB) and refuses a database whose name lacks "test".
 *
 * What it holds the write to:
 *   - the schema block is additive and splitter-safe, and runs twice;
 *   - one statement stores the question, the answer and their keys, and
 *     counts the turn on its conversation (turns, turn_no), the question's
 *     id before the answer's; a turn with no keys is stored all the same;
 *   - a key written twice is stored once;
 *   - if the keys cannot be written, the pair is still stored, untracked
 *     (sources_recorded FALSE, no keys), and that is logged; if that fails
 *     too, nothing is stored and both failures are logged;
 *   - turn numbers follow commit order: a turn waits for one in progress on
 *     the same conversation and takes the next number;
 *   - attachment_ids is stored on the question and read back as the filing
 *     tools read it (api/lib/mathis-actions/files.js earlierIds);
 *   - another user's or another company's conversation is never written;
 *   - through the question endpoint: a tracked turn carries ver:1 on both
 *     messages, the division names in its answer, its tool keys and the
 *     earlier answers it was given; a preview stores the pair untracked;
 *   - an older server's write (no ledger columns named) leaves the message
 *     untracked, with no turn number;
 *   - both messages carry the owner's access mark (access_mark), the
 *     fallback's too, and the mark follows a change of access;
 *   - text the database's JSON refuses (a NUL, half a surrogate pair) in a
 *     key's detail never makes a turn untracked;
 *   - a write whose reply was lost (no answer from the database) is not
 *     written a second time.
 *
 * Fixtures are invented (companies LDGA/LDGB, logins ld-*); nothing here
 * reaches a model or the network.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool, Client } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_ledger_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mathis-ledger-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
// The stand-in model below ignores it; nothing reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
delete process.env.VERCEL_ENV;

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const section = t => console.log('\n' + t);

const pool = new Pool({ connectionString: URL_, max: 8 });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const makeSql = c => async (strings, ...values) => {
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
      sent.push(JSON.parse(JSON.stringify(body)));
      const turn = script ? script(body, callIndex++) : { text: 'ok', stop: 'end_turn' };
      const gen = eventsFor(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt = require('jsonwebtoken');
let share = null;
try { share = require(root('api/lib/mathis-share.js')); } catch (e) { share = null; }
const askHandler = require(root('api/ai/mathis.js'));

const REAL_ERROR = console.error;
const LOGGED = [];
async function quiet(fn) {
  console.error = (...a) => { LOGGED.push(a.map(String).join(' ')); };
  try { return await fn(); } finally { console.error = REAL_ERROR; }
}
async function part(name, fn) {
  try { await fn(); } catch (e) { ok(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : String(e)); }
}

const CO = 'LDGA', CO2 = 'LDGB';
const IDS = {}, TOKENS = {};
const PEOPLE = {
  'ld-owner': { co: CO, roles: { turf: 'level3', paving: 'level1', quarry: 'level3' }, role: 'level3' },
  'ld-other': { co: CO, roles: { turf: 'level1' }, role: 'level1' },
  'ld-far':   { co: CO2, roles: { turf: 'admin' }, role: 'admin' },
};
function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function ask(as, body) {
  const res = fakeRes();
  const req = { method: 'POST', query: {}, body, headers: { authorization: 'Bearer ' + TOKENS[as], 'x-fct-page-rev': '99' } };
  callIndex = 0;
  await quiet(() => askHandler(req, res));
  return res;
}

async function cleanUp() {
  for (const co of [CO, CO2]) {
    await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [co]);
    await q('DELETE FROM mathis_threads WHERE company_code = $1', [co]);
    await q('DELETE FROM mathis_usage WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_gaps WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}

const mkThread = async (user, company = CO, division = 'all') => Number((await q(
  'INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, $3) RETURNING id', [company, IDS[user], division]))[0].id);
const messagesOf = threadId => q(`SELECT id, role, content, division, attachment_ids, turn_no, sources_recorded, access_mark
  FROM mathis_messages WHERE thread_id = $1 ORDER BY id`, [threadId]);
const keysOf = threadId => q(`SELECT message_id, thread_id, company_code, ref, source_key, source_doc_id, detail, fetched_at
  FROM mathis_turn_sources WHERE thread_id = $1 ORDER BY message_id, ref, source_key`, [threadId]);
const turnsOf = async threadId => Number((await q('SELECT turns FROM mathis_threads WHERE id = $1', [threadId]))[0].turns);
const MARK = 'm1:0123456789abcdef0123456789abcdef';
const W = (threadId, o = {}) => Object.assign({
  threadId, companyCode: CO, userId: IDS['ld-owner'], question: 'Sample question', answer: 'Sample answer.',
  division: 'all', attachmentIds: [], tracked: true, records: [], accessMark: MARK,
}, o);

(async () => {
  try {
    // ── The schema ─────────────────────────────────────────────────────────
    section('The schema block, the way every deploy applies it');
    await part('schema', async () => {
      const statementsIn = file => fs.readFileSync(root(file), 'utf8')
        .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(s => s.trim()).filter(Boolean);
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      const mine = all.filter(s => /mathis_turn_sources/.test(s)
        || /^ALTER TABLE mathis_(threads|messages)\s+ADD COLUMN IF NOT EXISTS (turns|turn_no|sources_recorded|access_mark)\b/.test(s));
      ok('the ledger block: 4 new columns, the table, its 4 later columns and its index (10 statements)', mine.length === 10,
        mine.map(s => s.slice(0, 60)).join(' | '));
      ok('…each additive: ADD COLUMN IF NOT EXISTS, CREATE TABLE IF NOT EXISTS or CREATE INDEX IF NOT EXISTS',
        mine.every(s => /^ALTER TABLE \w+\s+ADD COLUMN IF NOT EXISTS /.test(s) || /^CREATE TABLE IF NOT EXISTS mathis_turn_sources \(/.test(s)
          || /^CREATE INDEX IF NOT EXISTS idx_mathis_turn_sources_thread\s+ON mathis_turn_sources \(thread_id, message_id\)$/.test(s)));
      ok('…splitter-safe: no CHECK, DO block, $$, DROP, function, trigger or comment inside a statement',
        mine.every(s => !/\bCHECK\b|\$\$|^\s*DO\b|\bDROP\b|\bFUNCTION\b|\bTRIGGER\b|--/i.test(s)));
      const table = mine.find(s => /^CREATE TABLE IF NOT EXISTS mathis_turn_sources/.test(s)) || '';
      ok('…the plan\'s table: keyed (message_id, ref, source_key), cascading from the message and the conversation',
        /message_id\s+BIGINT\s+NOT NULL REFERENCES mathis_messages\(id\) ON DELETE CASCADE/.test(table)
          && /thread_id\s+BIGINT\s+NOT NULL REFERENCES mathis_threads\(id\) ON DELETE CASCADE/.test(table)
          && /company_code\s+TEXT\s+NOT NULL/.test(table) && /ref\s+TEXT\s+NOT NULL/.test(table)
          && /source_key\s+TEXT\s+NOT NULL/.test(table) && /PRIMARY KEY \(message_id, ref, source_key\)/.test(table), table);
      ok('…after the messages and the conversations it references',
        all.indexOf(table) > all.findIndex(s => /^CREATE TABLE IF NOT EXISTS mathis_messages \(/.test(s))
          && all.indexOf(table) > all.findIndex(s => /^CREATE TABLE IF NOT EXISTS mathis_threads \(/.test(s)));
      let error = null;
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) {
          try { await q(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; }
        }
      }
      ok('auth-schema.sql then neon-schema.sql apply twice more, cleanly', !error, error);
      const cols = await q(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE (table_name = 'mathis_threads' AND column_name = 'turns') OR (table_name = 'mathis_messages' AND column_name IN ('turn_no', 'sources_recorded', 'access_mark'))
           OR table_name = 'mathis_turn_sources' ORDER BY table_name, column_name`);
      const col = (t, c) => cols.find(x => x.table_name === t && x.column_name === c) || {};
      ok('turns is a whole number, 0 by default; turn_no may be NULL; sources_recorded is FALSE by default',
        col('mathis_threads', 'turns').data_type === 'integer' && /^0/.test(String(col('mathis_threads', 'turns').column_default))
          && col('mathis_threads', 'turns').is_nullable === 'NO'
          && col('mathis_messages', 'turn_no').is_nullable === 'YES'
          && /false/i.test(String(col('mathis_messages', 'sources_recorded').column_default))
          && col('mathis_messages', 'sources_recorded').is_nullable === 'NO', cols);
      ok('access_mark is text and may be NULL (an older server writes none)',
        col('mathis_messages', 'access_mark').data_type === 'text' && col('mathis_messages', 'access_mark').is_nullable === 'YES', cols);
      ok('the table has source_doc_id, label, detail (JSONB) and fetched_at (now by default)',
        col('mathis_turn_sources', 'source_doc_id').data_type === 'bigint' && col('mathis_turn_sources', 'label').data_type === 'text'
          && col('mathis_turn_sources', 'detail').data_type === 'jsonb' && /now\(\)/i.test(String(col('mathis_turn_sources', 'fetched_at').column_default)));
    });

    await cleanUp();
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Ledger A', '{turf,paving,quarry}'), ($2, 'Ledger B', '{turf}')", [CO, CO2]);
    for (const [username, p] of Object.entries(PEOPLE)) {
      IDS[username] = Number((await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, FALSE) RETURNING id`, [username, p.co, p.role, JSON.stringify(p.roles)]))[0].id);
      TOKENS[username] = jwt.sign({ userId: IDS[username], username, name: username, companyCode: p.co, role: p.role,
        divisionRoles: p.roles, isPlatformAdmin: false }, process.env.JWT_SECRET);
    }

    ok('api/lib/mathis-share.js loads and has writeTurn', Boolean(share && typeof share.writeTurn === 'function'));
    if (!share || typeof share.writeTurn !== 'function') throw new Error('no ledger to test: api/lib/mathis-share.js is missing');
    const sql = makeSql(pool);

    // ── One statement ──────────────────────────────────────────────────────
    section('One statement stores the question, the answer and their keys');
    await part('chained write', async () => {
      const t = await mkThread('ld-owner');
      const records = [
        { m: 'q', ref: 'a', key: 'doc:41', doc: 41, detail: null },
        { m: 'q', ref: 'ver', key: 'ver:1' },
        { m: 'a', ref: 'd1', key: 'q:jobs:turf:full', detail: { fields: ['contract'], input: { dataset: 'jobs', limit: 40 } } },
        { m: 'a', ref: 'scan', key: 'n:paving' },
        { m: 'a', ref: 'ver', key: 'ver:1' },
      ];
      const r = await quiet(() => share.writeTurn(sql, W(t, { question: 'How are the jobs?', answer: 'Sample Job 1 is on track.', records,
        attachmentIds: [41] })));
      const msgs = await messagesOf(t);
      const keys = await keysOf(t);
      ok('it is stored, and says so with both ids', r.stored === true && r.fallback === false && r.tracked === true
        && Number.isSafeInteger(r.questionId) && Number.isSafeInteger(r.answerId), r);
      ok('the question and the answer, in that order, the question\'s id first',
        msgs.length === 2 && msgs[0].role === 'user' && msgs[1].role === 'assistant' && Number(msgs[0].id) < Number(msgs[1].id)
          && Number(msgs[0].id) === r.questionId && Number(msgs[1].id) === r.answerId
          && msgs[0].content === 'How are the jobs?' && msgs[1].content === 'Sample Job 1 is on track.', msgs);
      ok('both tracked, both turn 1, both keeping their division', msgs.every(m => m.sources_recorded === true && m.turn_no === 1 && m.division === 'all'));
      ok('the conversation counts one turn', await turnsOf(t) === 1);
      ok('attachment_ids is on the question only', JSON.stringify(msgs[0].attachment_ids) === '[41]' && msgs[1].attachment_ids === null);
      ok('every key, on its own message, with its ref, the company and the conversation',
        keys.length === 5 && keys.every(k => k.company_code === CO && Number(k.thread_id) === t && k.fetched_at)
          && keys.filter(k => Number(k.message_id) === r.questionId).map(k => `${k.ref}|${k.source_key}`).join() === 'a|doc:41,ver|ver:1'
          && keys.filter(k => Number(k.message_id) === r.answerId).map(k => `${k.ref}|${k.source_key}`).join() === 'd1|q:jobs:turf:full,scan|n:paving,ver|ver:1',
        keys.map(k => `${k.message_id}|${k.ref}|${k.source_key}`));
      const doc = keys.find(k => k.source_key === 'doc:41');
      const qk = keys.find(k => k.source_key === 'q:jobs:turf:full');
      ok('a library document\'s id is kept in source_doc_id, and a query\'s fields and input in detail',
        doc && Number(doc.source_doc_id) === 41 && qk && qk.source_doc_id === null
          && qk.detail && JSON.stringify(qk.detail.fields) === '["contract"]'
          && qk.detail.input && qk.detail.input.dataset === 'jobs' && qk.detail.input.limit === 40 && Object.keys(qk.detail).length === 2, [doc, qk]);

      ok('both carry the owner\'s access mark', msgs.every(m => m.access_mark === MARK), msgs.map(m => m.access_mark));

      // The next turn on the same conversation is turn 2, asked on a page.
      const r2 = await quiet(() => share.writeTurn(sql, W(t, { division: 'paving', records: [{ m: 'a', ref: 'ver', key: 'ver:1' }] })));
      const m2 = (await messagesOf(t)).slice(2);
      ok('the next turn is turn 2, and the conversation counts two', r2.stored && m2.length === 2 && m2.every(m => m.turn_no === 2) && await turnsOf(t) === 2);
      ok('…both of its messages keep the division it was asked in (paving)', m2.every(m => m.division === 'paving'), m2.map(m => m.division));
    });

    await part('zero keys', async () => {
      const t = await mkThread('ld-owner');
      const r = await quiet(() => share.writeTurn(sql, W(t, { question: 'hello', answer: 'Hello.', records: [] })));
      const msgs = await messagesOf(t);
      ok('a turn with no keys at all still returns both ids and is stored',
        r.stored && r.questionId && r.answerId && msgs.length === 2 && (await keysOf(t)).length === 0 && msgs.every(m => m.turn_no === 1), [r, msgs]);
    });

    await part('duplicates', async () => {
      const t = await mkThread('ld-owner');
      const dup = { m: 'a', ref: 'd1', key: 'n:turf' };
      const r = await quiet(() => share.writeTurn(sql, W(t, { records: [dup, Object.assign({}, dup), { m: 'a', ref: 'd2', key: 'n:turf' }] })));
      const keys = await keysOf(t);
      ok('a key given twice for one message and ref is stored once (another ref keeps its own)',
        r.stored && keys.length === 2 && keys.map(k => `${k.ref}|${k.source_key}`).join() === 'd1|n:turf,d2|n:turf', keys);
      ok('mergeKeys drops what the table would refuse: empty, NULL and non-string keys and refs',
        share.mergeKeys([{ m: 'a', ref: 'd1', key: '' }, { m: 'a', ref: 'd1', key: null }, { m: 'a', ref: null, key: 'n:turf' },
          { m: 'a', ref: 'd1', key: 5 }, { m: 'x', ref: 'd1', key: 'n:turf' }, { m: 'a', ref: 'd1', key: 'n:turf' }]).length === 1);
    });

    // ── The fallback ───────────────────────────────────────────────────────
    section('When the keys cannot be written, the pair is kept, untracked');
    await part('fallback', async () => {
      const t = await mkThread('ld-owner');
      LOGGED.length = 0;
      share._test.breakKeys = true;
      let r;
      try { r = await quiet(() => share.writeTurn(sql, W(t, { question: 'Q kept', answer: 'A kept.', records: [{ m: 'a', ref: 'd1', key: 'n:turf' }], attachmentIds: [7] }))); }
      finally { share._test.breakKeys = false; }
      const msgs = await messagesOf(t);
      ok('the question and the answer are both stored, by the one fallback statement', r.stored && r.fallback && r.tracked === false
        && msgs.length === 2 && msgs[0].content === 'Q kept' && msgs[1].content === 'A kept.', [r, msgs]);
      ok('…untracked (sources_recorded FALSE), with their turn number and the question\'s attachment ids',
        msgs.every(m => m.sources_recorded === false && m.turn_no === 1) && JSON.stringify(msgs[0].attachment_ids) === '[7]');
      ok('…and no key at all', (await keysOf(t)).length === 0);
      ok('…both carrying the owner\'s access mark', msgs.every(m => m.access_mark === MARK), msgs.map(m => m.access_mark));
      ok('the failure is logged', LOGGED.some(l => /turn write failed/.test(l)), LOGGED);

      // Both fail: a question the table refuses (NULL content) fails the
      // statement and its fallback alike.
      const t2 = await mkThread('ld-owner');
      LOGGED.length = 0;
      const r2 = await quiet(() => share.writeTurn(sql, W(t2, { question: null })));
      ok('if the fallback fails too, nothing is stored — not half a turn', r2.stored === false && (await messagesOf(t2)).length === 0
        && (await keysOf(t2)).length === 0 && await turnsOf(t2) === 0, r2);
      ok('…and both failures are logged', LOGGED.some(l => /turn write failed/.test(l)) && LOGGED.some(l => /history write failed/.test(l)), LOGGED);
    });

    await part('lost reply', async () => {
      // The statement is stored, then the reply is lost on the way back (a
      // dropped connection, a gateway error): no SQLSTATE, so the turn is
      // never written a second time.
      for (const [label, fail] of [['a lost reply (fetch failed)', () => new Error('fetch failed')],
        ['a reset connection (ECONNRESET)', () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
        ['a connection exception (class 08)', () => Object.assign(new Error('connection failure'), { code: '08006' })]]) {
        const t = await mkThread('ld-owner');
        const lossy = async (strings, ...values) => { await sql(strings, ...values); throw fail(); };
        LOGGED.length = 0;
        const r = await quiet(() => share.writeTurn(lossy, W(t, { records: [{ m: 'a', ref: 'd1', key: 'n:turf' }] })));
        const msgs = await messagesOf(t);
        ok(`${label}: the turn is stored once, tracked with its keys, never a second time untracked`,
          msgs.length === 2 && msgs.every(m => m.sources_recorded === true && m.turn_no === 1) && await turnsOf(t) === 1
            && (await keysOf(t)).length === 1 && r.stored === false && r.fallback === false, [r, msgs.map(m => `${m.role}:${m.turn_no}:${m.sources_recorded}`)]);
        ok('  …and that is logged', LOGGED.some(l => /turn write failed/.test(l)), LOGGED);
      }
    });

    await part('text the JSON refuses', async () => {
      const t = await mkThread('ld-owner');
      LOGGED.length = 0;
      const value = 'Sample\u0000Job \ud83d';
      const r = await quiet(() => share.writeTurn(sql, W(t, { records: [
        { m: 'a', ref: 'd1', key: 'q:jobs:turf:full', detail: { fields: ['job'], input: { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value }] } } },
        { m: 'a', ref: 'ver', key: 'ver:1' }] })));
      const msgs = await messagesOf(t);
      const k = (await keysOf(t)).find(x => x.source_key === 'q:jobs:turf:full');
      ok('a filter value with a NUL and half a surrogate pair: the turn is stored tracked, its keys with it',
        r.stored && r.tracked && !r.fallback && msgs.every(m => m.sources_recorded === true) && k
          && k.detail.input.filters[0].value === 'Sample\uFFFDJob \uFFFD', [r, k && k.detail, LOGGED]);
    });

    // ── Whose conversation ─────────────────────────────────────────────────
    section('Only the owner\'s own conversation, in their company, is written');
    await part('ownership', async () => {
      const t = await mkThread('ld-owner');
      const wrongUser = await quiet(() => share.writeTurn(sql, W(t, { userId: IDS['ld-other'] })));
      const wrongCo = await quiet(() => share.writeTurn(sql, W(t, { companyCode: CO2 })));
      ok('another user\'s id stores nothing, and says so', wrongUser.stored === false && wrongUser.questionId === null);
      ok('another company stores nothing, and says so', wrongCo.stored === false && wrongCo.questionId === null);
      ok('…the conversation has no messages, no keys and no turns', (await messagesOf(t)).length === 0 && (await keysOf(t)).length === 0 && await turnsOf(t) === 0);
    });

    // ── Turn numbers ───────────────────────────────────────────────────────
    section('Turn numbers follow commit order');
    await part('commit order', async () => {
      const t = await mkThread('ld-owner');
      await quiet(() => share.writeTurn(sql, W(t, { question: 'first' })));
      const holder = new Client({ connectionString: URL_ });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        // Another turn on the same conversation, in progress: it holds the row.
        await holder.query('UPDATE mathis_threads SET turns = turns + 1, updated_at = NOW() WHERE id = $1', [t]);
        let settled = false;
        const waiting = quiet(() => share.writeTurn(sql, W(t, { question: 'second' }))).then(x => { settled = true; return x; });
        await new Promise(r => setTimeout(r, 400));
        ok('a turn on a conversation with a turn in progress waits for it', settled === false);
        await holder.query("INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded) VALUES ($1, 'user', 'in progress', 'all', 2, TRUE)", [t]);
        await holder.query('COMMIT');
        const r = await waiting;
        const msgs = await messagesOf(t);
        const second = msgs.filter(m => m.content === 'second' || (m.role === 'assistant' && Number(m.id) === r.answerId));
        ok('…and takes the next number once it is committed (turns + 1)', r.stored && second.length === 2 && second.every(m => m.turn_no === 3)
          && await turnsOf(t) === 3, msgs.map(m => `${m.content}:${m.turn_no}`));
      } finally { await holder.query('ROLLBACK').catch(() => {}); await holder.end().catch(() => {}); }
    });

    // ── Attachments ────────────────────────────────────────────────────────
    section('attachment_ids, as the filing tools read it back');
    await part('attachments', async () => {
      const t = await mkThread('ld-owner');
      await quiet(() => share.writeTurn(sql, W(t, { attachmentIds: [101, 102] })));
      await quiet(() => share.writeTurn(sql, W(t, { attachmentIds: [] })));
      // earlierIds (api/lib/mathis-actions/files.js) reads them with this statement.
      const src = fs.readFileSync(root('api/lib/mathis-actions/files.js'), 'utf8');
      const m = /async function earlierIds\(b\)[\s\S]*?b\.sql`([\s\S]*?)`/.exec(src);
      const text = m ? m[1].replace(/\$\{b\.ctx\.threadId\}/, '$1') : null;
      const rows = text ? await q(text, [t]) : [];
      ok('the files tools\' own read finds the ids on the question that carried them, and none on a question without',
        Boolean(text) && rows.length === 1 && JSON.stringify(rows[0].attachment_ids) === '[101,102]', rows);
    });

    // ── An older server ────────────────────────────────────────────────────
    section('An older server\'s write is untracked');
    await part('old instance', async () => {
      const t = await mkThread('ld-owner');
      await q("INSERT INTO mathis_messages (thread_id, role, content, division) VALUES ($1, 'user', 'old q', 'all'), ($1, 'assistant', 'old a', 'all')", [t]);
      const msgs = await messagesOf(t);
      ok('messages written without the ledger columns have no turn number and are not tracked',
        msgs.length === 2 && msgs.every(m => m.turn_no === null && m.sources_recorded === false), msgs);
    });

    // ── Through the question endpoint ──────────────────────────────────────
    section('Through the question endpoint (api/ai/mathis.js)');
    await part('endpoint', async () => {
      // A greeting naming three divisions the owner holds; no tool.
      script = () => ({ text: 'Hi — I can look up Turf Management, Paving and the Quarry for you.', stop: 'end_turn' });
      const r1 = await ask('ld-owner', { message: 'hello', division: 'all', renders: ['query'] });
      const done1 = (r1.chunks.join('') + JSON.stringify(r1.body || {}));
      const t = Number(((/"threadId":(\d+)/.exec(done1)) || [])[1]);
      const m1 = await messagesOf(t);
      const k1 = await keysOf(t);
      const keysOn = (rows, id) => rows.filter(k => Number(k.message_id) === Number(id)).map(k => `${k.ref}|${k.source_key}`);
      ok('the turn is stored, tracked, as turn 1', m1.length === 2 && m1.every(m => m.sources_recorded === true && m.turn_no === 1), m1);
      ok('ver:1 on both messages', keysOn(k1, m1[0].id).includes('ver|ver:1') && keysOn(k1, m1[1].id).includes('ver|ver:1'), k1);
      ok('the answer carries the divisions it names, each held then (n:)',
        ['scan|n:turf', 'scan|n:paving', 'scan|n:quarry'].every(k => keysOn(k1, m1[1].id).includes(k))
          && !keysOn(k1, m1[1].id).some(k => /^d\d/.test(k)), keysOn(k1, m1[1].id));

      // The next turn calls a tool and is given the first answer.
      script = (body, i) => (i === 0
        ? { tools: [{ name: 'get_division_figures', input: { division: 'quarry' } }], stop: 'tool_use' }
        : { text: 'Here is the summary.', stop: 'end_turn' });
      await ask('ld-owner', { message: 'and the quarry figures?', division: 'all', renders: ['query'], threadId: t });
      const m2 = (await messagesOf(t)).slice(2);
      const k2 = await keysOf(t);
      ok('the second turn is turn 2', m2.length === 2 && m2.every(m => m.turn_no === 2 && m.sources_recorded === true));
      ok('its answer names the earlier answer it was given (inh, by id)', keysOn(k2, m2[1].id).includes(`inh|inhref:${m1[1].id}`), keysOn(k2, m2[1].id));
      ok('its tool call\'s keys are under d1 (a non-job roll-up is owner-only, and keyed to its division)',
        keysOn(k2, m2[1].id).includes(`d1|only:${IDS['ld-owner']}`) && keysOn(k2, m2[1].id).includes('d1|n:quarry'), keysOn(k2, m2[1].id));
      ok('the question naming the quarry is not scanned: the asker\'s words, not Mathis\'s (PM-PLR-5)',
        !keysOn(k2, m2[0].id).some(k => k.startsWith('scan|')), keysOn(k2, m2[0].id));

      // A preview deploy keeps its turns untracked.
      process.env.VERCEL_ENV = 'preview';
      script = () => ({ text: 'Turf Management looks fine.', stop: 'end_turn' });
      try { await ask('ld-owner', { message: 'turf?', division: 'all', renders: ['query'], threadId: t }); }
      finally { delete process.env.VERCEL_ENV; }
      const m3 = (await messagesOf(t)).slice(4);
      ok('a preview stores the pair untracked, with no keys', m3.length === 2 && m3.every(m => m.sources_recorded === false && m.turn_no === 3)
        && (await keysOf(t)).every(k => !m3.some(m => Number(m.id) === Number(k.message_id))), m3);
      process.env.VERCEL_ENV = 'production';
      try { await ask('ld-owner', { message: 'and again', division: 'all', renders: ['query'], threadId: t }); }
      finally { delete process.env.VERCEL_ENV; }
      const m4 = (await messagesOf(t)).slice(6);
      ok('production tracks, with ver:1', m4.length === 2 && m4.every(m => m.sources_recorded === true)
        && keysOn(await keysOf(t), m4[1].id).includes('ver|ver:1'));
      const all = await messagesOf(t);
      ok('every message the endpoint wrote, the preview\'s too, carries one access mark, the same while access is the same',
        all.length === 8 && all.every(m => /^m1:[0-9a-f]{32}$/.test(String(m.access_mark))) && new Set(all.map(m => m.access_mark)).size === 1,
        all.map(m => m.access_mark));
      // The owner's Paving level changes: the next turn carries another mark.
      await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify({ turf: 'level3', paving: 'level2', quarry: 'level3' }), IDS['ld-owner']]);
      script = () => ({ text: 'Sample answer.', stop: 'end_turn' });
      try { await ask('ld-owner', { message: 'once more', division: 'all', renders: ['query'], threadId: t }); }
      finally { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(PEOPLE['ld-owner'].roles), IDS['ld-owner']]); }
      const m5 = (await messagesOf(t)).slice(8);
      ok('  …and another mark once their access changed', m5.length === 2 && m5[0].access_mark === m5[1].access_mark
        && /^m1:/.test(String(m5[0].access_mark)) && m5[0].access_mark !== all[0].access_mark, m5.map(m => m.access_mark));
    });
  } catch (e) {
    ok('the suite ran to the end', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
  } finally {
    await cleanUp().catch(() => {});
    await pool.end().catch(() => {});
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
