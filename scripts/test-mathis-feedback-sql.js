#!/usr/bin/env node
'use strict';
/**
 * Thumbs tied to the exact answer (learning plan, part 8) against a real
 * Postgres: the question endpoint (api/ai/mathis.js) stores turns with their
 * keys, the feedback endpoint (api/ai/mathis-feedback.js) ties a thumb to
 * the answer it is about, and the gap log and each answer's numbers carry
 * the conversation's and the answer's ids.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-mathis-feedback-sql.js
 *      The database must exist (owned by fct_test_user) with auth-schema.sql
 *      and neon-schema.sql loaded. It makes and removes two companies of its
 *      own (FBKA, FBKB) and refuses a database whose name lacks "test".
 *
 * What it holds them to:
 *   - a message id that checks out (an answer in the caller's own chat):
 *     the thumb points at it, its words are the stored question and answer
 *     (never the ones the page sent), and its keys are the answer's and its
 *     question's mathis_turn_sources rows, as stored;
 *   - one thumb per person per answer: a second press, or the other thumb,
 *     updates the row; a correction is a row of its own;
 *   - ids that do not check out are dropped, never refused: another
 *     person's answer, a question, nonsense, another company's answer; a
 *     dropped id is not then looked for by its words;
 *   - an older page (no id): the newest answer in the caller's own chat
 *     with the same words gets the thumb and its keys; no match, or
 *     another person's chat, leaves it untied with no keys;
 *   - after a level drop the keys copied are the ones the answer was built
 *     at (so a reader judged against them later is held), not today's;
 *   - VERCEL_ENV=preview: no keys are written (a row a preview last wrote
 *     holds none), and an answer a preview stored gets none later either;
 *   - reasons outside the list are 'other', the note is capped, renders
 *     keep short names only, and a deleted chat leaves its thumbs' words;
 *   - the gap log: "I don't have that for the quarry" writes one 'no_data'
 *     row with the conversation's and the answer's ids, an ordinary answer
 *     none; each stored answer gets one row of numbers (no words) with the
 *     system prompt's short hash; a preview writes neither.
 *
 * Fixtures are invented (companies FBKA and FBKB, logins fbk-*, Sample
 * Field Job A); nothing here reaches a model or the network.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_feedback_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mathis-feedback-sql-secret';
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
const sql = async (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return pool.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => sql };
  return origLoad.apply(this, arguments);
};

// ── The stand-in model: scripted turns, with the usage a response carries ──
const sdkPath = require.resolve('@anthropic-ai/sdk');
let script = null;
let callIndex = 0;
function* eventsFor(turn) {
  yield { type: 'message_start', message: { model: 'claude-opus-5-5',
    usage: { input_tokens: 1200, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 1, speed: 'fast' } } };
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
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || 'end_turn' }, usage: { output_tokens: 40 } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: (body) => {
      const turn = script ? script(body, callIndex++) : { text: 'ok', stop: 'end_turn' };
      const gen = eventsFor(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt = require('jsonwebtoken');
const share = require(root('api/lib/mathis-share.js'));
const askHandler = require(root('api/ai/mathis.js'));
const feedbackHandler = require(root('api/ai/mathis-feedback.js'));
let signals = null;
try { signals = require(root('api/lib/mathis-signals.js')); } catch { signals = null; }

const REAL_ERROR = console.error;
const REAL_LOG = console.log;
// The endpoints' own log lines ("[mathis] answer …") kept off the report.
async function quiet(fn) {
  console.error = () => {};
  console.log = (...a) => { if (!/^\[mathis/.test(String(a[0]))) REAL_LOG(...a); };
  try { return await fn(); } finally { console.error = REAL_ERROR; console.log = REAL_LOG; }
}
async function part(name, fn) {
  try { await fn(); } catch (e) { ok(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : String(e)); }
}

const CO = 'FBKA';
const CO2 = 'FBKB';
const FULL = { turf: 'level3', paving: 'level3', quarry: 'level3' };
const L = {};   // login -> { id, token, company }
function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, flushHeaders() {},
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function addLogin(name, company, roles) {
  const id = Number((await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
    VALUES ($1, $2, 'x', 'level3', $3, FALSE) RETURNING id`, [name, company, JSON.stringify(roles)]))[0].id);
  const token = jwt.sign({ userId: id, username: name, name, companyCode: company, role: 'level3', divisionRoles: roles,
    isPlatformAdmin: false }, process.env.JWT_SECRET);
  L[name] = { id, token, company };
}
const setRoles = (name, roles) => q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), L[name].id]);
const authzOf = (name, roles) => ({ userId: L[name].id, companyCode: L[name].company, role: 'level3', divisionRoles: roles,
  allowedDivisions: ['turf', 'paving', 'quarry'], isPlatformAdmin: false, username: name });

/** One question as `who`; the scripted model answers `text`. → { threadId, questionId, answerId } */
async function ask(who, message, { threadId = null, text = 'Sample answer.', tools = null } = {}) {
  script = (body, i) => (tools && i === 0 ? { tools, stop: 'tool_use' } : { text, stop: 'end_turn' });
  callIndex = 0;
  const res = fakeRes();
  const body = { message, division: 'all', renders: ['query'] };
  if (threadId) body.threadId = threadId;
  await quiet(() => askHandler({ method: 'POST', query: {}, body, headers: { authorization: 'Bearer ' + L[who].token, 'x-fct-page-rev': '99' } }, res));
  const b = res.body || {};
  return { threadId: Number(b.threadId) || threadId, questionId: Number(b.questionId) || null, answerId: Number(b.answerId) || null, status: res.statusCode };
}
/** One thumb as `who`. → { status, body } */
async function thumb(who, body) {
  const res = fakeRes();
  await quiet(() => feedbackHandler({ method: 'POST', query: {}, body, headers: { authorization: 'Bearer ' + L[who].token } }, res));
  return { status: res.statusCode, body: res.body };
}
const rowsOf = who => q('SELECT * FROM mathis_feedback WHERE company_code = $1 AND user_id = $2 ORDER BY id', [L[who].company, L[who].id]);
const lastRow = async who => { const r = await rowsOf(who); return r[r.length - 1] || null; };
const clearRows = () => q('DELETE FROM mathis_feedback WHERE company_code IN ($1, $2)', [CO, CO2]);
// A message's stored keys, in the shape the thumb copies them.
const sourcesOf = async (id, m) => (await q(`SELECT ref, source_key AS key, source_doc_id AS doc, detail
  FROM mathis_turn_sources WHERE message_id = $1 ORDER BY ref, source_key`, [id])).map(r => ({ m, ref: r.ref, key: r.key, doc: r.doc == null ? null : Number(r.doc), detail: r.detail }));
const norm = list => JSON.stringify((list || []).map(k => ({ m: k.m, ref: k.ref, key: k.key, doc: k.doc == null ? null : Number(k.doc), detail: k.detail == null ? null : k.detail })));
const part_ = (keys, m) => (keys || []).filter(k => k.m === m);

async function cleanUp() {
  for (const c of [CO, CO2]) {
    await q('DELETE FROM mathis_feedback WHERE company_code = $1', [c]).catch(() => {});
    await q('DELETE FROM mathis_turn_stats WHERE company_code = $1', [c]).catch(() => {});
    await q('DELETE FROM mathis_gaps WHERE company_code = $1', [c]).catch(() => {});
    await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [c]).catch(() => {});
    await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [c]);
    await q('DELETE FROM mathis_threads WHERE company_code = $1', [c]);
    await q('DELETE FROM mathis_usage WHERE company_code = $1', [c]).catch(() => {});
    await q('DELETE FROM app_data WHERE key LIKE $1', [c + ':%']);
    await q('DELETE FROM users WHERE company_code = $1', [c]);
    await q('DELETE FROM companies WHERE code = $1', [c]);
  }
}

(async () => {
  try {
    await cleanUp();
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Feedback Test A', '{turf,paving,quarry}')", [CO]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Feedback Test B', '{turf,paving,quarry}')", [CO2]);
    await addLogin('fbk-owner', CO, FULL);
    await addLogin('fbk-other', CO, FULL);
    await addLogin('fbk-b', CO2, FULL);
    const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'mathis_feedback'`)).map(r => r.column_name);
    ok('mathis_feedback has the part 8 columns', ['message_id', 'kind', 'reason', 'keys', 'renders', 'from_server', 'updated_at'].every(c => cols.includes(c)), cols);

    // The conversation every part below uses: two stored turns with keys.
    const t1 = await ask('fbk-owner', 'How is Paving doing on Sample Field Job A?', { text: 'Paving has 20 sample jobs open.' });
    const t2 = await ask('fbk-owner', 'And Turf?', { threadId: t1.threadId, text: 'Turf has 4 sample jobs open.' });
    ok('the question endpoint stored both turns and gave their ids', t1.answerId && t1.questionId && t2.answerId && t2.threadId === t1.threadId, [t1, t2]);
    const aKeys = await sourcesOf(t1.answerId, 'a');
    const qKeys = await sourcesOf(t1.questionId, 'q');
    ok('  the first answer was stored with keys (a Paving key among them)', aKeys.length >= 2 && aKeys.some(k => /paving/.test(k.key)), aKeys.map(k => k.key));

    section('A thumb tied to its answer');
    await part('tied', async () => {
      await clearRows();
      const longNote = 'n'.repeat(1500);
      const r = await thumb('fbk-owner', { verdict: 'down', messageId: t1.answerId, division: 'all',
        asked: 'A question the page made up', answered: 'Words the page made up', digests: [{ kind: 'query', label: 'Jobs' }],
        note: longNote, reason: ['wrong_figure', 'sideways', 'missing'], renders: ['query', 'ondemand', 'Not A Name!', 'query'] });
      const row = await lastRow('fbk-owner');
      ok('it is taken', r.status === 200 && r.body && r.body.ok === true, r);
      ok('  and points at the answer, in its conversation (no threadId was sent)', row && Number(row.message_id) === t1.answerId && Number(row.thread_id) === t1.threadId, row && [row.message_id, row.thread_id]);
      ok('  the stored words come from the database, not from the page', row && row.asked === 'How is Paving doing on Sample Field Job A?'
        && row.answered === 'Paving has 20 sample jobs open.' && row.from_server === true, row && [row.asked, row.answered, row.from_server]);
      ok('  its keys are the answer\'s turn sources, exactly', row && norm(part_(row.keys, 'a')) === norm(aKeys), row && [part_(row.keys, 'a'), aKeys]);
      ok('  and its question\'s, exactly (the attachments a reader must also meet)', row && norm(part_(row.keys, 'q')) === norm(qKeys)
        && (row.keys || []).length === aKeys.length + qKeys.length, row && [part_(row.keys, 'q'), qKeys]);
      ok('  the reasons kept in order, one outside the list as "other"', row && row.reason === 'wrong_figure,missing,other', row && row.reason);
      ok('  the note capped at 1,000 characters', row && row.note && row.note.length === 1000, row && row.note && row.note.length);
      ok('  renders keep the short names only, once each', row && JSON.stringify(row.renders) === JSON.stringify(['query', 'ondemand']), row && row.renders);
      // As many claims as the question endpoint reads (api/lib/mathis-tools.js
      // MAX_RENDERS): the Mathis page sends sixteen with 'markdown' (part 1b),
      // and a later claim must not fall off the thumb's copy.
      const fs_ = require('fs');
      const capOf = f => Number((fs_.readFileSync(root(f), 'utf8').match(/^const MAX_RENDERS = (\d+);/m) || [])[1]);
      ok('  the thumb keeps as many claims as a question is read with', capOf('api/ai/mathis-feedback.js') === capOf('api/lib/mathis-tools.js')
        && capOf('api/lib/mathis-tools.js') >= 20, [capOf('api/ai/mathis-feedback.js'), capOf('api/lib/mathis-tools.js')]);
      const twenty = ['query', 'library', 'open', 'preview', 'ondemand', 'markdown', 'action', 'files', 'multi', 'browse', 'plans', 'compare',
        'places', 'po-file', 'make', 'tags', 'claim-a', 'claim-b', 'claim-c', 'claim-d'];
      await thumb('fbk-owner', { verdict: 'up', messageId: t2.answerId, asked: 'x', answered: 'y', renders: twenty });
      const all = (await rowsOf('fbk-owner')).find(x => Number(x.message_id) === t2.answerId);
      ok('  …twenty claims, the Mathis page\'s sixteen among them, kept whole and in order', all && JSON.stringify(all.renders) === JSON.stringify(twenty), all && all.renders);
      ok('  a thumb, not yet changed, and the page\'s digests kept as what the screen showed', row && row.kind === 'thumb' && row.updated_at == null
        && Array.isArray(row.digests) && row.digests[0].label === 'Jobs', row && [row.kind, row.updated_at, row.digests]);
    });

    section('A thumbs-up keeps no reasons, and the division is the answer\'s own');
    await part('up and division', async () => {
      await clearRows();
      ok('reasonOf: reasons on a thumbs-up are none', feedbackHandler.reasonOf(['wrong_figure'], 'up') === null
        && feedbackHandler.reasonOf('wrong_figure', 'up') === null && feedbackHandler.reasonOf(['wrong_figure'], 'down') === 'wrong_figure');
      await thumb('fbk-owner', { verdict: 'up', messageId: t1.answerId, division: 'paving', asked: 'x', answered: 'y', reason: ['wrong_figure', 'missing'] });
      let row = await lastRow('fbk-owner');
      ok('  a POST of a thumbs-up with reasons stores none', row && row.verdict === 'up' && row.reason == null, row && [row.verdict, row.reason]);
      ok('tied, the division is the one the answer was stored with (the Mathis page\'s "all"), not the page\'s claim ("paving")',
        row && row.division === 'all', row && row.division);
      await thumb('fbk-owner', { verdict: 'up', threadId: t1.threadId, division: 'paving', asked: 'x', answered: 'Words no answer here has.' });
      row = await lastRow('fbk-owner');
      ok('  untied, the page\'s division is kept, as before', row && row.message_id == null && row.division === 'paving', row && [row.message_id, row.division]);
    });

    section('A second press updates the same row');
    await part('second press', async () => {
      await clearRows();
      await thumb('fbk-owner', { verdict: 'down', messageId: t1.answerId, asked: 'x', answered: 'y', reason: 'wrong_figure', note: 'Sample note' });
      const first = await lastRow('fbk-owner');
      await new Promise(r => setTimeout(r, 20));
      await thumb('fbk-owner', { verdict: 'up', messageId: t1.answerId, asked: 'x', answered: 'y' });
      let rows = await rowsOf('fbk-owner');
      ok('the other thumb replaces it: one row, now up', rows.length === 1 && rows[0].verdict === 'up' && Number(rows[0].id) === Number(first.id), rows.map(r => [r.id, r.verdict]));
      ok('  its reasons and note go with the thumbs-down they belonged to', rows[0].reason == null && rows[0].note == null, [rows[0].reason, rows[0].note]);
      ok('  it says when it changed, and keeps when it was first given', rows[0].updated_at != null
        && new Date(rows[0].created_at).getTime() === new Date(first.created_at).getTime(), [rows[0].created_at, rows[0].updated_at]);
      ok('  and still carries the answer\'s keys', norm(part_(rows[0].keys, 'a')) === norm(aKeys));
      await thumb('fbk-owner', { verdict: 'down', messageId: t1.answerId, asked: 'x', answered: 'y', reason: ['too_much'], note: 'Too long' });
      rows = await rowsOf('fbk-owner');
      ok('down again: still one row, with the new reason and note', rows.length === 1 && rows[0].verdict === 'down' && rows[0].reason === 'too_much' && rows[0].note === 'Too long',
        rows.map(r => [r.verdict, r.reason, r.note]));
      await thumb('fbk-owner', { verdict: 'up', messageId: t2.answerId, asked: 'x', answered: 'y' });
      rows = await rowsOf('fbk-owner');
      ok('a thumb on the other answer is a row of its own', rows.length === 2 && rows.map(r => Number(r.message_id)).sort().join() === [t1.answerId, t2.answerId].sort().join(), rows.map(r => r.message_id));
      await thumb('fbk-other', { verdict: 'up', messageId: t1.answerId, asked: 'x', answered: 'y' });
      ok('  and another person\'s press never touches the owner\'s row', (await rowsOf('fbk-owner')).length === 2
        && (await rowsOf('fbk-owner')).find(r => Number(r.message_id) === t1.answerId).verdict === 'down');
    });

    section('Ids that do not check out are dropped, never refused');
    await part('dropped ids', async () => {
      await clearRows();
      const r = await thumb('fbk-other', { verdict: 'down', messageId: t1.answerId, threadId: t1.threadId,
        asked: 'What the other page showed', answered: 'Paving has 20 sample jobs open.' });
      const row = await lastRow('fbk-other');
      ok('another person\'s answer id: the thumb is kept', r.status === 200 && row, r);
      ok('  pointing at no answer and no conversation, with no keys', row && row.message_id == null && row.thread_id == null && row.keys == null && row.from_server === false,
        row && [row.message_id, row.thread_id, row.keys, row.from_server]);
      ok('  and only the words that page sent (nothing read from the owner\'s chat)', row && row.asked === 'What the other page showed', row && row.asked);

      await thumb('fbk-owner', { verdict: 'down', messageId: t1.questionId, threadId: t1.threadId, asked: 'q', answered: 'Paving has 20 sample jobs open.' });
      let own = await lastRow('fbk-owner');
      ok('a question\'s id (answers only): dropped, and not then looked for by its words', own && own.message_id == null && own.keys == null && own.from_server === false
        && Number(own.thread_id) === t1.threadId, own && [own.message_id, own.keys, own.thread_id]);

      for (const bad of ['abc', -5, 0, 1e20, '12; DROP TABLE x', { id: t1.answerId }]) {
        const rr = await thumb('fbk-owner', { verdict: 'up', messageId: bad, asked: 'q', answered: 'a' });
        own = await lastRow('fbk-owner');
        ok(`  an id like ${JSON.stringify(bad)}: taken, tied to nothing`, rr.status === 200 && own.message_id == null && own.keys == null, [rr.status, own.message_id]);
      }
      const gone = Number((await q('SELECT COALESCE(MAX(id), 0) + 1000 AS n FROM mathis_messages'))[0].n);
      await thumb('fbk-owner', { verdict: 'up', messageId: gone, asked: 'q', answered: 'a' });
      own = await lastRow('fbk-owner');
      ok('  an id that is no message at all: tied to nothing', own.message_id == null, own.message_id);
    });

    section('An older page sends no id');
    await part('old page', async () => {
      await clearRows();
      await thumb('fbk-owner', { verdict: 'up', threadId: t1.threadId, asked: 'And Turf?', answered: 'Turf has 4 sample jobs open.' });
      let row = await lastRow('fbk-owner');
      ok('a body whose words match one answer in its chat gets that answer and its keys',
        row && Number(row.message_id) === t2.answerId && row.from_server === true && norm(part_(row.keys, 'a')) === norm(await sourcesOf(t2.answerId, 'a')),
        row && [row.message_id, row.from_server]);
      await thumb('fbk-owner', { verdict: 'down', threadId: t1.threadId, asked: 'And Turf?', answered: 'Turf has 4 sample jobs open.' });
      ok('  and pressing again from it updates the same row', (await rowsOf('fbk-owner')).length === 1 && (await lastRow('fbk-owner')).verdict === 'down');

      const t3 = await ask('fbk-owner', 'And Turf again?', { threadId: t1.threadId, text: 'Turf has 4 sample jobs open.' });
      await clearRows();
      await thumb('fbk-owner', { verdict: 'up', threadId: t1.threadId, asked: 'x', answered: 'Turf has 4 sample jobs open.' });
      row = await lastRow('fbk-owner');
      ok('two answers with the same words: the newest', row && Number(row.message_id) === t3.answerId && row.asked === 'And Turf again?', row && [row.message_id, t3.answerId, row.asked]);

      await thumb('fbk-owner', { verdict: 'up', threadId: t1.threadId, asked: 'x', answered: 'Words no answer here has.' });
      row = await lastRow('fbk-owner');
      ok('words that match no answer: untied, with no keys, the page\'s words kept', row && row.message_id == null && row.keys == null && row.from_server === false
        && row.answered === 'Words no answer here has.' && Number(row.thread_id) === t1.threadId, row && [row.message_id, row.keys, row.thread_id]);

      await thumb('fbk-other', { verdict: 'up', threadId: t1.threadId, asked: 'x', answered: 'Paving has 20 sample jobs open.' });
      row = await lastRow('fbk-other');
      ok('words from another person\'s chat: untied (their chat id is dropped first)', row && row.message_id == null && row.thread_id == null && row.keys == null,
        row && [row.message_id, row.thread_id]);
    });

    section('A second company');
    await part('company B', async () => {
      await clearRows();
      await thumb('fbk-b', { verdict: 'down', messageId: t1.answerId, asked: 'x', answered: 'y' });
      let row = await lastRow('fbk-b');
      ok('company B\'s login with company A\'s answer id: kept as company B\'s, tied to nothing', row && row.company_code === CO2
        && row.message_id == null && row.keys == null && row.from_server === false, row && [row.company_code, row.message_id]);
      await thumb('fbk-b', { verdict: 'down', threadId: t1.threadId, asked: 'x', answered: 'Paving has 20 sample jobs open.' });
      row = await lastRow('fbk-b');
      ok('  with company A\'s chat and its words: untied', row && row.message_id == null && row.thread_id == null && row.keys == null, row && [row.message_id, row.thread_id]);
      ok('  and nothing was written under company A', (await q('SELECT count(*)::int AS n FROM mathis_feedback WHERE company_code = $1', [CO]))[0].n === 0);
      const tb = await ask('fbk-b', 'How is Turf doing?', { text: 'Turf has 2 sample jobs open.' });
      await thumb('fbk-owner', { verdict: 'up', messageId: tb.answerId, asked: 'x', answered: 'y' });
      row = await lastRow('fbk-owner');
      ok('  and the other way: company A\'s login with company B\'s answer id is dropped', tb.answerId && row && row.message_id == null && row.keys == null, row && row.message_id);
    });

    section('After a level drop, the keys are the ones the answer was built at');
    await part('level drop', async () => {
      await clearRows();
      await setRoles('fbk-owner', FULL);
      const then = authzOf('fbk-owner', FULL);
      const thread = Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, L['fbk-owner'].id]))[0].id);
      const card = share.cardKeys({ kind: 'po.create', division: 'paving' }, then);
      const ver = m => ({ m, ref: 'ver', key: 'ver:1' });
      const w = await quiet(() => share.writeTurn(sql, { threadId: thread, companyCode: CO, userId: L['fbk-owner'].id,
        question: 'Make a purchase order for Sample Field Job A.', answer: 'The card is ready.', division: 'all', attachmentIds: [],
        tracked: true, accessMark: share.accessMark(then),
        records: [ver('q'), ver('a')].concat(card.map(k => ({ m: 'a', ref: 'd1', key: k.key, detail: k.detail || null }))) }));
      const stored = await sourcesOf(w.answerId, 'a');
      ok('an answer with a Paving change card, built at level 3', w.stored && stored.some(k => k.key === 'card:po.create:paving:level3'), stored.map(k => k.key));
      ok('  its owner meets its keys at level 3', await share.ownerMeetsKeys(sql, then, stored) === true);
      const L1 = { turf: 'level3', paving: 'level1', quarry: 'level3' };
      await setRoles('fbk-owner', L1);
      const tokenNow = jwt.sign({ userId: L['fbk-owner'].id, username: 'fbk-owner', name: 'fbk-owner', companyCode: CO, role: 'level3', divisionRoles: L1,
        isPlatformAdmin: false }, process.env.JWT_SECRET);
      const saved = L['fbk-owner'].token;
      L['fbk-owner'].token = tokenNow;
      let r;
      try { r = await thumb('fbk-owner', { verdict: 'down', messageId: w.answerId, asked: 'x', answered: 'y', reason: 'wrong_figure' }); }
      finally { L['fbk-owner'].token = saved; }
      const row = await lastRow('fbk-owner');
      ok('at Paving level 1 the thumb is still taken and tied', r.status === 200 && row && Number(row.message_id) === w.answerId, [r.status, row && row.message_id]);
      ok('  with the keys as the answer was stored (level 3), not rebuilt at today\'s level', row && norm(part_(row.keys, 'a')) === norm(stored)
        && (row.keys || []).some(k => k.key === 'card:po.create:paving:level3'), row && row.keys);
      ok('  so whoever is judged against them now is held: its own owner, at level 1, no longer meets them',
        row && await share.ownerMeetsKeys(sql, authzOf('fbk-owner', L1), row.keys) === false);
      await setRoles('fbk-owner', FULL);
    });

    section('An answer given earlier answers carries their keys');
    await part('inherited keys', async () => {
      await clearRows();
      await setRoles('fbk-owner', FULL);
      const a2Keys = await sourcesOf(t2.answerId, 'a');
      ok('(the second answer of the chat was given the first: an inhref marker, and a Turf key of its own, no Paving one)',
        a2Keys.some(k => k.key === `inhref:${t1.answerId}`) && !a2Keys.some(k => /paving/.test(k.key)) && a2Keys.some(k => /turf/.test(k.key)), a2Keys.map(k => k.key));
      await thumb('fbk-owner', { verdict: 'down', messageId: t2.answerId, asked: 'x', answered: 'y' });
      const row = await lastRow('fbk-owner');
      const inh = (row && row.keys || []).filter(k => k.m === 'i');
      ok('a thumb on the second answer carries the first answer\'s keys (a Paving one among them), each saying where it came from',
        row && Number(row.message_id) === t2.answerId && inh.some(k => /paving/.test(k.key)) && inh.every(k => Number(k.from) === t1.answerId)
          && !inh.some(k => /^(inhref|ver):/.test(k.key)), row && row.keys);
      ok('  and its own keys as before', row && norm(part_(row.keys, 'a')) === norm(a2Keys));
      const turfOnly = { turf: 'level3' };
      ok('  so a login without the first turn\'s division (Turf only) does not meet them',
        row && await share.ownerMeetsKeys(sql, authzOf('fbk-owner', turfOnly), row.keys) === false);
      ok('  while the owner with every division still does', row && await share.ownerMeetsKeys(sql, authzOf('fbk-owner', FULL), row.keys) === true);

      // Followed back through more than one: an answer given only the second
      // carries the first's keys too.
      const then = authzOf('fbk-owner', FULL);
      const ver = m => ({ m, ref: 'ver', key: 'ver:1' });
      const chain = await quiet(() => share.writeTurn(sql, { threadId: t1.threadId, companyCode: CO, userId: L['fbk-owner'].id,
        question: 'And after that?', answer: 'Sample chained answer.', division: 'all', attachmentIds: [], tracked: true, accessMark: share.accessMark(then),
        records: [ver('q'), ver('a'), { m: 'a', ref: 'inh', key: `inhref:${t2.answerId}` }] }));
      await thumb('fbk-owner', { verdict: 'down', messageId: chain.answerId, asked: 'x', answered: 'y' });
      const c = await lastRow('fbk-owner');
      const ci = (c && c.keys || []).filter(k => k.m === 'i');
      ok('an answer given only the second: the first\'s keys come through the second\'s marker (followed back)',
        chain.stored && c && Number(c.message_id) === chain.answerId && ci.some(k => /paving/.test(k.key) && Number(k.from) === t1.answerId)
          && ci.some(k => /turf/.test(k.key) && Number(k.from) === t2.answerId), c && c.keys);

      // One it cannot follow: in another chat, or stored without keys.
      const other = await ask('fbk-owner', 'A new chat about Paving?', { text: 'Paving has 20 sample jobs open.' });
      const stray = await quiet(() => share.writeTurn(sql, { threadId: other.threadId, companyCode: CO, userId: L['fbk-owner'].id,
        question: 'Q', answer: 'Sample stray answer.', division: 'all', attachmentIds: [], tracked: true, accessMark: share.accessMark(then),
        records: [ver('q'), ver('a'), { m: 'a', ref: 'inh', key: `inhref:${t1.answerId}` }] }));
      await thumb('fbk-owner', { verdict: 'down', messageId: stray.answerId, asked: 'x', answered: 'y' });
      const sr = await lastRow('fbk-owner');
      const only = `only:${L['fbk-owner'].id}`;
      ok('an earlier answer in another chat: held to its owner (an owner-only key), its keys not copied',
        sr && (sr.keys || []).some(k => k.m === 'i' && k.key === only) && !(sr.keys || []).some(k => k.m === 'i' && /paving/.test(k.key)), sr && sr.keys);
      await q('UPDATE mathis_messages SET sources_recorded = FALSE WHERE id = $1', [t1.answerId]);
      try {
        await thumb('fbk-owner', { verdict: 'up', messageId: t2.answerId, asked: 'x', answered: 'y' });
        const un = (await rowsOf('fbk-owner')).find(r => Number(r.message_id) === t2.answerId && r.kind === 'thumb');
        ok('  one stored without its keys: the same owner-only key in their place', un && (un.keys || []).some(k => k.m === 'i' && k.key === only)
          && !(un.keys || []).some(k => k.m === 'i' && /paving/.test(k.key)), un && un.keys);
        ok('  which no one else meets', un && await share.ownerMeetsKeys(sql, authzOf('fbk-other', FULL), un.keys) === false);
      } finally {
        await q('UPDATE mathis_messages SET sources_recorded = TRUE WHERE id = $1', [t1.answerId]);
      }
    });

    section('VERCEL_ENV=preview: no keys are written');
    await part('preview', async () => {
      await clearRows();
      process.env.VERCEL_ENV = 'preview';
      let r;
      try { r = await thumb('fbk-owner', { verdict: 'down', messageId: t1.answerId, asked: 'x', answered: 'y' }); }
      finally { delete process.env.VERCEL_ENV; }
      let row = await lastRow('fbk-owner');
      ok('a preview\'s thumb is stored with the stored words, in its conversation, but tied to no answer',
        r.status === 200 && row && row.message_id == null && Number(row.thread_id) === t1.threadId && row.from_server === true
          && row.answered === 'Paving has 20 sample jobs open.', row && [row.message_id, row.thread_id, row.from_server]);
      ok('  and no keys (counts only)', row && row.keys == null, row && row.keys);
      await thumb('fbk-owner', { verdict: 'up', messageId: t1.answerId, asked: 'x', answered: 'y' });
      const live = async () => (await rowsOf('fbk-owner')).filter(x => x.message_id != null);
      let tied = await live();
      ok('the live site\'s press on it is the one tied row, with the keys', tied.length === 1 && Number(tied[0].message_id) === t1.answerId
        && norm(part_(tied[0].keys, 'a')) === norm(aKeys) && tied[0].verdict === 'up', tied.map(x => [x.message_id, x.verdict]));
      process.env.VERCEL_ENV = 'preview';
      try { await thumb('fbk-owner', { verdict: 'down', messageId: t1.answerId, asked: 'x', answered: 'y', reason: 'wrong_figure' }); }
      finally { delete process.env.VERCEL_ENV; }
      tied = await live();
      ok('  and a preview pressing it again never touches that row: still up, with its keys, not changed',
        tied.length === 1 && tied[0].verdict === 'up' && norm(part_(tied[0].keys, 'a')) === norm(aKeys) && tied[0].updated_at == null && tied[0].reason == null,
        tied.map(x => [x.verdict, x.updated_at, x.reason]));
      row = await lastRow('fbk-owner');
      ok('  (its press is a row of its own, untied, with no keys)', row && row.message_id == null && row.keys == null && row.verdict === 'down', row && [row.message_id, row.verdict]);

      process.env.VERCEL_ENV = 'preview';
      let tp;
      try { tp = await ask('fbk-owner', 'How is Paving doing?', { text: 'Paving has 21 sample jobs open.' }); }
      finally { delete process.env.VERCEL_ENV; }
      await thumb('fbk-owner', { verdict: 'up', messageId: tp.answerId, asked: 'x', answered: 'y' });
      row = await lastRow('fbk-owner');
      ok('an answer a preview stored (untracked): the live site\'s thumb is tied but copies no keys', tp.answerId && row && Number(row.message_id) === tp.answerId && row.keys == null,
        row && [tp.answerId, row.message_id, row.keys]);
    });

    section('Kinds, and a deleted chat');
    await part('kinds', async () => {
      await clearRows();
      await thumb('fbk-owner', { verdict: 'down', messageId: t1.answerId, asked: 'x', answered: 'y' });
      await thumb('fbk-owner', { verdict: 'down', messageId: t1.answerId, kind: 'correction', asked: 'x', answered: 'y', note: 'It is 21' });
      await thumb('fbk-owner', { verdict: 'up', messageId: t1.answerId, kind: 'sideways', asked: 'x', answered: 'y' });
      const rows = await rowsOf('fbk-owner');
      ok('a correction is a row of its own; an unknown kind is a thumb', rows.length === 2
        && rows.filter(r => r.kind === 'thumb').length === 1 && rows.find(r => r.kind === 'thumb').verdict === 'up'
        && rows.filter(r => r.kind === 'correction').length === 1, rows.map(r => [r.kind, r.verdict]));
    });
    await part('deleted chat', async () => {
      await clearRows();
      const td = await ask('fbk-owner', 'How many tons on Sample Field Job A?', { text: 'About 412 tons.' });
      await thumb('fbk-owner', { verdict: 'down', messageId: td.answerId, asked: 'x', answered: 'y' });
      await q('DELETE FROM mathis_threads WHERE id = $1', [td.threadId]);
      const row = await lastRow('fbk-owner');
      ok('deleting the chat keeps the thumb and its words (the box says so), no longer pointing at it',
        row && row.message_id == null && row.thread_id == null && row.answered === 'About 412 tons.' && row.asked === 'How many tons on Sample Field Job A?' && row.keys != null,
        row && [row.message_id, row.thread_id, row.answered]);
    });

    section('The gap log and each answer\'s numbers, with their ids');
    await part('gaps and numbers', async () => {
      await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]);
      const g = await ask('fbk-owner', 'How much stone is left at the quarry?', { text: 'I don\'t have that for the quarry.' });
      const gaps = await q('SELECT kind, division, detail, asked, thread_id, message_id FROM mathis_gaps WHERE company_code = $1', [CO]);
      ok('"I don\'t have that for the quarry" writes one no_data gap', gaps.length === 1 && gaps[0].kind === 'no_data', gaps);
      ok('  pointing at its conversation and its answer', gaps[0] && Number(gaps[0].thread_id) === g.threadId && Number(gaps[0].message_id) === g.answerId, gaps[0]);
      ok('  its detail the phrase\'s name, never the answer\'s words', gaps[0] && gaps[0].detail === 'said: I don\'t have', gaps[0] && gaps[0].detail);
      ok('  and no words of the question either (a soft gap is counts only; it points at its answer)', gaps[0] && gaps[0].asked == null, gaps[0] && gaps[0].asked);
      const ix = (await q(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'mathis_gaps' AND indexname IN ('idx_mathis_gaps_message', 'idx_mathis_gaps_thread') ORDER BY indexname`));
      ok('the gap log\'s ids are indexed, so a deleted chat or answer is not a walk over the whole log',
        ix.length === 2 && /\(message_id\)/.test(ix[0].indexdef) && /\(thread_id\)/.test(ix[1].indexdef) && ix.every(x => /WHERE/.test(x.indexdef)), ix);
      await ask('fbk-owner', 'And Turf?', { threadId: g.threadId, text: 'Turf has 4 sample jobs open.' });
      ok('an ordinary answer writes none', (await q('SELECT count(*)::int AS n FROM mathis_gaps WHERE company_code = $1', [CO]))[0].n === 1);

      const st = (await q('SELECT * FROM mathis_turn_stats WHERE message_id = $1', [g.answerId]))[0];
      ok('the answer has one row of numbers', st && st.company_code === CO, st);
      ok('  with the model the response named, its speed and effort, and the call and tool counts',
        st && st.model === 'claude-opus-5-5' && st.speed === 'fast' && st.effort === 'low' && st.model_calls === 1 && st.tool_calls === 0 && st.ended === 'end_turn',
        st && [st.model, st.speed, st.effort, st.model_calls, st.tool_calls, st.ended]);
      ok('  the tokens as the response counted them', st && st.input_tokens === 1200 && st.cache_read_tokens === 800 && st.cache_write_tokens === 100 && st.output_tokens === 40,
        st && [st.input_tokens, st.cache_read_tokens, st.cache_write_tokens, st.output_tokens]);
      ok('  and the system prompt\'s short hash', st && /^[0-9a-f]{12}$/.test(st.prompt_rev) && (!signals || st.prompt_rev === signals.promptRev(askHandler.SYSTEM)), st && st.prompt_rev);
      const textCols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'mathis_turn_stats' AND data_type = 'text'`)).map(r => r.column_name).sort();
      ok('  numbers and short codes only: no column for words', JSON.stringify(textCols) === JSON.stringify(['company_code', 'effort', 'ended', 'model', 'prompt_rev', 'speed']), textCols);
      const t4 = await ask('fbk-owner', 'Which job has the most tons?', { tools: [{ name: 'get_division_figures', input: { division: 'paving' } }], text: 'Sample Field Job A.' });
      const st4 = (await q('SELECT * FROM mathis_turn_stats WHERE message_id = $1', [t4.answerId]))[0];
      ok('an answer after a read: two calls summed, one tool, efforts in order', st4 && st4.model_calls === 2 && st4.tool_calls === 1 && st4.effort === 'low,medium'
        && st4.input_tokens === 2400 && st4.output_tokens === 80, st4 && [st4.model_calls, st4.tool_calls, st4.effort, st4.input_tokens, st4.output_tokens]);

      await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]);
      process.env.VERCEL_ENV = 'preview';
      let gp;
      try { gp = await ask('fbk-owner', 'How much stone is left at the quarry?', { text: 'I don\'t have that for the quarry.' }); }
      finally { delete process.env.VERCEL_ENV; }
      ok('VERCEL_ENV=preview: the same answer writes no gap', (await q('SELECT count(*)::int AS n FROM mathis_gaps WHERE company_code = $1', [CO]))[0].n === 0);
      ok('  and no numbers', gp.answerId && (await q('SELECT count(*)::int AS n FROM mathis_turn_stats WHERE message_id = $1', [gp.answerId]))[0].n === 0, gp);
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
