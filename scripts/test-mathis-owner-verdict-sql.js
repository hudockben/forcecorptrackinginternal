#!/usr/bin/env node
'use strict';
/**
 * Owner withholding (sharing, PR 3) end to end against a real Postgres: the
 * question endpoint (api/ai/mathis.js) writes turns with their keys and the
 * owner's access mark, the owner's access changes in the users table, and
 * the conversation endpoint (GET /api/ai/mathis-module?id=N) and the next
 * question's replay judge them (api/lib/mathis-share.js ownerVerdict).
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-mathis-owner-verdict-sql.js
 *      The database must exist (owned by fct_test_user) with auth-schema.sql
 *      and neon-schema.sql loaded. It makes and removes one company of its
 *      own (OVDA) and refuses a database whose name lacks "test".
 *
 * What it holds them to:
 *   - a tracked answer that named Paving is shown while the owner holds
 *     Paving and held back, in the conversation and the replay, once they
 *     do not; their question stays;
 *   - an answer built on the quarry's figures (a figures builder not yet
 *     checked) is held back once the owner loses the quarry;
 *   - an answer with a change card is held back once the owner's level in
 *     the card's division shows less of such a card;
 *   - an answer a preview stored, first in its conversation, and one the
 *     fallback write kept, are held back once the owner's access has
 *     changed, and shown while it has not;
 *   - an answer an older server stored first in its conversation is still
 *     shown (nothing records what it read);
 *   - a conversation removed between the window read and the keys read
 *     answers 503, never its answers unjudged.
 *
 * Fixtures are invented (company OVDA, logins ov-*); nothing here reaches a
 * model or the network.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_owner_verdict_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mathis-owner-verdict-secret';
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
// Every statement the endpoints run; `hook` sees each one first.
let hook = null;
const sql = async (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (hook) await hook(text, values);
  return pool.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => sql };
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
const share = require(root('api/lib/mathis-share.js'));
const askHandler = require(root('api/ai/mathis.js'));
const moduleHandler = require(root('api/ai/mathis-module.js'));
const P3 = typeof share.ownerVerdict === 'function';

const REAL_ERROR = console.error;
const LOGGED = [];
async function quiet(fn) {
  console.error = (...a) => { LOGGED.push(a.map(String).join(' ')); };
  try { return await fn(); } finally { console.error = REAL_ERROR; }
}
async function part(name, fn) {
  try { await fn(); } catch (e) { ok(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : String(e)); }
}

const CO = 'OVDA';
const FULL = { turf: 'level3', paving: 'level3', quarry: 'level3' };
let OWNER = null, TOKEN = null;
function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, flushHeaders() {},
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
/** One question as the owner; the scripted model answers `text`, after `tools` if given. → { threadId, sent } */
async function ask(message, { threadId = null, text = 'Sample answer.', tools = null } = {}) {
  script = (body, i) => (tools && i === 0 ? { tools, stop: 'tool_use' } : { text, stop: 'end_turn' });
  callIndex = 0;
  sent.length = 0;
  const res = fakeRes();
  const body = { message, division: 'all', renders: ['query'] };
  if (threadId) body.threadId = threadId;
  await quiet(() => askHandler({ method: 'POST', query: {}, body, headers: { authorization: 'Bearer ' + TOKEN, 'x-fct-page-rev': '99' } }, res));
  const all = res.chunks.join('') + JSON.stringify(res.body || {});
  return { threadId: Number(((/"threadId":(\d+)/.exec(all)) || [])[1]) || threadId, sent: sent.slice() };
}
/** GET ?id=threadId as the owner. */
async function open(threadId) {
  const res = fakeRes();
  await quiet(() => moduleHandler({ method: 'GET', query: { id: String(threadId) }, headers: { authorization: 'Bearer ' + TOKEN } }, res));
  return res;
}
const setRoles = roles => q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), OWNER]);
const shownOf = res => ((res.body && res.body.messages) || []).map(m => (m.withheld ? 'held back' : m.content));
const replayOf = r => (r.sent[0] ? r.sent[0].messages.slice(0, -1).map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))) : null);
const mkThread = async () => Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, OWNER]))[0].id);

async function cleanUp() {
  await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

(async () => {
  try {
    await cleanUp();
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Owner Verdict A', '{turf,paving,quarry}')", [CO]);
    OWNER = Number((await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ('ov-owner', $1, 'x', 'level3', $2, FALSE) RETURNING id`, [CO, JSON.stringify(FULL)]))[0].id);
    TOKEN = jwt.sign({ userId: OWNER, username: 'ov-owner', name: 'ov-owner', companyCode: CO, role: 'level3', divisionRoles: FULL,
      isPlatformAdmin: false }, process.env.JWT_SECRET);
    ok('api/lib/mathis-share.js has ownerVerdict', P3);
    const WITHHELD = share.WITHHELD_TEXT || 'This answer used information you can no longer open.';
    const REPLAY_WITHHELD = share.REPLAY_WITHHELD || '(An earlier answer here used data you can no longer open.)';
    const REPLAY_UNCHECKED = share.REPLAY_UNCHECKED || '(An earlier answer here could not be checked just now.)';

    section('A tracked answer, judged as its owner is now');
    await part('tracked', async () => {
      await setRoles(FULL);
      const r1 = await ask('How is Paving doing?', { text: 'Paving has 20 sample jobs open.' });
      const t = r1.threadId;
      const before = await open(t);
      ok('while the owner holds Paving, the answer that named it is shown', before.statusCode === 200
        && JSON.stringify(shownOf(before)) === JSON.stringify(['How is Paving doing?', 'Paving has 20 sample jobs open.']), [before.statusCode, shownOf(before)]);
      await setRoles({ turf: 'level3', quarry: 'level3' });
      const after = await open(t);
      ok('once they do not, it is held back and their question stays',
        after.statusCode === 200 && JSON.stringify(shownOf(after)) === JSON.stringify(['How is Paving doing?', 'held back'])
          && after.body.messages[1].content === WITHHELD, [after.statusCode, shownOf(after)]);
      const r2 = await ask('And Turf?', { threadId: t });
      ok('…and the next question\'s replay carries the placeholder in its place', JSON.stringify(replayOf(r2)) === JSON.stringify(['How is Paving doing?', REPLAY_WITHHELD]), replayOf(r2));
    });

    await part('figures', async () => {
      await setRoles(FULL);
      const r1 = await ask('Quarry figures?', { tools: [{ name: 'get_division_figures', input: { division: 'quarry' } }], text: 'Here is the summary.' });
      const t = r1.threadId;
      const before = await open(t);
      await setRoles({ turf: 'level3', paving: 'level3' });
      const after = await open(t);
      ok('an answer built on the quarry\'s figures: shown while the quarry is held, held back once it is lost',
        before.statusCode === 200 && !before.body.messages[1].withheld && after.statusCode === 200 && after.body.messages[1].withheld === true,
        [shownOf(before), shownOf(after)]);
    });

    await part('change card', async () => {
      await setRoles(FULL);
      const t = await mkThread();
      const authz = { userId: OWNER, companyCode: CO, role: 'level3', divisionRoles: FULL, allowedDivisions: ['turf', 'paving', 'quarry'], isPlatformAdmin: false };
      const card = share.cardKeys({ kind: 'po.create', division: 'paving' }, authz);
      const ver = m => ({ m, ref: 'ver', key: 'ver:1' });
      await quiet(() => share.writeTurn(sql, { threadId: t, companyCode: CO, userId: OWNER, question: 'Make a purchase order.', answer: 'The card is ready.',
        division: 'all', attachmentIds: [], tracked: true, accessMark: share.accessMark(authz),
        records: [ver('q'), ver('a')].concat(card.map(k => ({ m: 'a', ref: 'd1', key: k.key, detail: k.detail || null }))) }));
      const before = await open(t);
      await setRoles({ turf: 'level3', paving: 'level1', quarry: 'level3' });
      const after = await open(t);
      ok('an answer with a change card: shown at the card\'s level, held back once the owner\'s level there shows less of it',
        card.some(k => k.key === 'card:po.create:paving:level3') && !before.body.messages[1].withheld && after.body.messages[1].withheld === true,
        [card.map(k => k.key), shownOf(before), shownOf(after)]);
    });

    section('Answers stored without their keys');
    await part('preview', async () => {
      await setRoles(FULL);
      process.env.VERCEL_ENV = 'preview';
      let r1;
      try { r1 = await ask('How is Paving doing?', { text: 'Paving has 20 sample jobs open.' }); }
      finally { delete process.env.VERCEL_ENV; }
      const t = r1.threadId;
      const rows = await q('SELECT sources_recorded, turn_no, access_mark FROM mathis_messages WHERE thread_id = $1 ORDER BY id', [t]);
      ok('a preview stores the turn untracked, with the owner\'s access mark', rows.length === 2
        && rows.every(m => m.sources_recorded === false && /^m1:/.test(String(m.access_mark))), rows);
      const same = await open(t);
      ok('an answer a preview stored, first in its conversation: shown while the owner\'s access is the same',
        same.statusCode === 200 && !same.body.messages[1].withheld, shownOf(same));
      await setRoles({ turf: 'level3', quarry: 'level3' });
      const changed = await open(t);
      ok('  …held back once it has changed (Paving lost)', changed.statusCode === 200 && changed.body.messages[1].withheld === true, shownOf(changed));
      const r2 = await ask('And Turf?', { threadId: t });
      ok('  …and in the next question\'s replay', JSON.stringify(replayOf(r2)) === JSON.stringify(['How is Paving doing?', REPLAY_WITHHELD]), replayOf(r2));
    });

    await part('fallback', async () => {
      await setRoles(FULL);
      share._test.breakKeys = true;
      let r1;
      try { r1 = await ask('How is Paving doing?', { text: 'Paving has 20 sample jobs open.' }); }
      finally { share._test.breakKeys = false; }
      const t = r1.threadId;
      const rows = await q('SELECT sources_recorded, access_mark FROM mathis_messages WHERE thread_id = $1 ORDER BY id', [t]);
      ok('the fallback write keeps the turn untracked, with the owner\'s access mark',
        rows.length === 2 && rows.every(m => m.sources_recorded === false && /^m1:/.test(String(m.access_mark))), rows);
      const same = await open(t);
      await setRoles({ turf: 'level3', quarry: 'level3' });
      const changed = await open(t);
      ok('an answer the fallback write kept: shown while the access is the same, held back once it has changed',
        !same.body.messages[1].withheld && changed.body.messages[1].withheld === true, [shownOf(same), shownOf(changed)]);
    });

    await part('older server', async () => {
      await setRoles(FULL);
      const t = await mkThread();
      await q("INSERT INTO mathis_messages (thread_id, role, content, division) VALUES ($1, 'user', 'How is Paving doing?', 'all'), ($1, 'assistant', 'Paving has 20 sample jobs open.', 'all')", [t]);
      await setRoles({ turf: 'level3', quarry: 'level3' });
      const res = await open(t);
      ok('an answer an older server stored first in its conversation is still shown (nothing records what it read)',
        res.statusCode === 200 && !res.body.messages[1].withheld, shownOf(res));
    });

    section('A conversation removed between the two reads');
    await part('removed', async () => {
      await setRoles(FULL);
      const r1 = await ask('How is Paving doing?', { text: 'Paving has 20 sample jobs open.' });
      const t = r1.threadId;
      await setRoles({ turf: 'level3', quarry: 'level3' });
      const removeBeforeKeys = id => async text => {
        if (/LEFT JOIN mathis_turn_sources/.test(text)) { hook = null; await q('DELETE FROM mathis_threads WHERE id = $1', [id]); }
      };
      hook = removeBeforeKeys(t);
      let res;
      try { res = await open(t); } finally { hook = null; }
      ok('GET ?id answers 503, never the answer unjudged', res.statusCode === 503 && !(res.body && res.body.messages), [res.statusCode, res.body]);
      await setRoles(FULL);
      const r2 = await ask('How is Paving doing?', { text: 'Paving has 20 sample jobs open.' });
      await setRoles({ turf: 'level3', quarry: 'level3' });
      hook = removeBeforeKeys(r2.threadId);
      let r3;
      try { r3 = await ask('Say that again.', { threadId: r2.threadId }); } finally { hook = null; }
      ok('  …and the replay of the next question carries "could not be checked", never the answer',
        JSON.stringify(replayOf(r3)) === JSON.stringify(['How is Paving doing?', REPLAY_UNCHECKED]), replayOf(r3));
    });
  } catch (e) {
    ok('the suite ran to the end', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
  } finally {
    hook = null;
    await cleanUp().catch(() => {});
    await pool.end().catch(() => {});
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
