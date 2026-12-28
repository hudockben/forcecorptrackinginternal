#!/usr/bin/env node
'use strict';
/**
 * Change cards and shared conversations (sharing plan PR 6, §5.3), end to end
 * against a real Postgres: the Mathis page's shared reads
 * (api/ai/mathis-module.js), a follow-up's turns (api/ai/mathis.js with
 * seedFrom) and the confirm (api/ai/mathis-actions.js, store.js
 * claimConfirm).
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-mathis-share-actions.js
 *      The database must exist (owned by fct_test_user) with auth-schema.sql
 *      and neon-schema.sql loaded. It makes and removes a company of its own
 *      (FUAC) and refuses a database whose name lacks "test".
 *
 * What it holds them to:
 *   - a shared read never returns an action card, proposal or result, and
 *     never reads the action rows;
 *   - a follow-up's turns offer no change or filing tool, even for a change
 *     asked for in words, and make no card;
 *   - a confirm by anyone but the card's owner, or from any thread but the
 *     card's own, is refused in the confirming statement itself (a guard:
 *     the actions work built it; it fails with user_id or thread_id taken
 *     out of claimConfirm).
 *
 * Fixtures are invented (company FUAC, logins fa-*, "Sample" words); the
 * model is a stand-in, and nothing reaches a model or the network.
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_share_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-mathis-share-actions';
process.env.DATABASE_URL = 'postgres://shareact:test@ep-shareact-test.us-east-2.aws.neon.tech/neondb';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
delete process.env.VERCEL_ENV;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  \u2713 ${label}`); }
  else { failed++; console.log(`  \u2717 ${label}${detail !== undefined ? '  \u2014 ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}
const section = name => console.log(`\n${name}`);
async function part(name, fn) {
  section(name);
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : String(e)); }
}

// ── The stand-in model ──────────────────────────────────────────────────────
const sdkPath = require.resolve('@anthropic-ai/sdk');
const SENT = [];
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
    create: body => {
      SENT.push(JSON.parse(JSON.stringify(body)));
      const turn = script ? script(body, callIndex++) : { text: 'Sample answer.', stop: 'end_turn' };
      const gen = eventsFor(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const realNeon = require('@neondatabase/serverless');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const share = require(root('api/lib/mathis-share.js'));
const actions_ = require(root('api/lib/mathis-actions'));
const askHandler = require(root('api/ai/mathis.js'));
const moduleHandler = require(root('api/ai/mathis-module.js'));
const actionsHandler = require(root('api/ai/mathis-actions.js'));

const PROPOSED = [];
const realPropose = actions_.propose;
actions_.propose = function (o, name) { PROPOSED.push(name); return realPropose.apply(this, arguments); };

const CO = 'FUAC';
const REAL = { error: console.error };
async function quiet(fn) {
  console.error = () => {};
  try { return await fn(); } finally { console.error = REAL.error; }
}
function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}

(async () => {
  const pgc = new Client({ connectionString: URL_ });
  await pgc.connect();
  const q = (text, values) => pgc.query(text, values).then(r => r.rows);
  const LOG = [];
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

  async function cleanUp() {
    await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]).catch(() => {});
    await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]).catch(() => {});
    await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [CO]).catch(() => {});
    await q('DELETE FROM mathis_thread_marks WHERE company_code = $1', [CO]).catch(() => {});
    await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
    await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
    await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
    await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
    await q('DELETE FROM users WHERE company_code = $1', [CO]);
    await q('DELETE FROM companies WHERE code = $1', [CO]);
  }

  try {
    await cleanUp();
    await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Share Actions', $2)`, [CO, ['turf', 'paving', 'purchase_orders']]);
    const mkUser = async (username, divisionRoles, role) => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
        VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [username, CO, role, JSON.stringify(divisionRoles)]);
      const id = Number(r[0].id);
      return { id, username, company: CO, token: jwt.sign({ userId: id, username, companyCode: CO }, process.env.JWT_SECRET) };
    };
    const owner = await mkUser('fa-owner', { turf: 'level3' }, 'level3');
    const reader = await mkUser('fa-reader', { turf: 'level3' }, 'level3');

    const VER = `ver:${share.LEDGER_VERSION || 1}`;
    const mkConv = async (u, pairs) => {
      const tid = Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, u.id]))[0].id);
      for (const p of pairs) {
        const no = (await q('UPDATE mathis_threads SET turns = turns + 1 WHERE id = $1 RETURNING turns', [tid]))[0].turns;
        for (const [role, content] of [['user', p.q], ['assistant', p.a]]) {
          const mid = Number((await q(`INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded)
            VALUES ($1, $2, $3, 'all', $4, TRUE) RETURNING id`, [tid, role, content, no]))[0].id);
          for (const key of [VER].concat(role === 'assistant' ? ['n:turf'] : [])) {
            await q('INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key) VALUES ($1, $2, $3, $4, $5)',
              [mid, tid, CO, key === VER ? 'ver' : 'd1', key]);
          }
        }
      }
      return tid;
    };
    const card = (u, tid, extra = {}) => Object.assign({ id: crypto.randomBytes(16).toString('hex'), company_code: CO, user_id: u.id, username: u.username,
      thread_id: tid, kind: 'po.create', verb: 'create', division: 'turf', status: 'proposed',
      card: { kind: 'po.create', division: 'turf', title: 'Sample card zq-card', record: 'Sample record' } }, extra);
    const putCard = async c => q(`INSERT INTO mathis_actions (id, company_code, user_id, username, thread_id, source_text, kind, verb, division, status, card, expires_at)
      VALUES ($1, $2, $3, $4, $5, 'Sample words', $6, $7, $8, $9, $10, NOW() + INTERVAL '1 hour')`,
      [c.id, c.company_code, c.user_id, c.username, c.thread_id, c.kind, c.verb, c.division, c.status, JSON.stringify(c.card)]);
    const call = async (handler, { method = 'GET', query = {}, body, token } = {}) => {
      const res = fakeRes();
      await quiet(() => handler({ method, headers: token ? { authorization: `Bearer ${token}` } : {}, query, body }, res));
      return res;
    };
    async function ask(u, body) {
      const res = fakeRes();
      callIndex = 0;
      await quiet(() => askHandler({ method: 'POST', query: {}, body, headers: { authorization: 'Bearer ' + u.token, 'x-fct-page-rev': '99' } }, res));
      return res;
    }
    const RENDERS = ['query', 'library', 'open', 'action', 'files', 'preview', 'multi', 'browse'];
    const turnId = () => 'fa' + crypto.randomBytes(6).toString('hex');

    const orig = await mkConv(owner, [{ q: 'Sample question about Turf orders', a: 'Sample answer about Turf orders.' }]);
    const theCard = card(owner, orig);
    await putCard(theCard);
    const turns = Number((await q('SELECT turns FROM mathis_threads WHERE id = $1', [orig]))[0].turns);
    const shared = await call(moduleHandler, { method: 'POST', token: owner.token, body: { action: 'share', id: orig, turns, visibility: 'people', addPeople: [reader.id] } });
    assert('the owner shares a conversation with a change card in it', shared.statusCode === 200, shared.body);

    await part('A shared read never returns an action card', async () => {
      LOG.length = 0;
      const v = await call(moduleHandler, { token: reader.token, query: { shared: String(orig) } });
      assert('the reader opens it', v.statusCode === 200 && (v.body.messages || []).length === 2, [v.statusCode, v.body]);
      const allowed = ['thread', 'messages', 'cut', 'pinned', 'endId', 'truncated', 'followUp'];
      assert('…its answer carries words only: no card, proposal or result', Object.keys(v.body).every(k => allowed.includes(k))
        && (v.body.messages || []).every(m => Object.keys(m).sort().join() === 'content,createdAt,role'), Object.keys(v.body));
      assert('…and nothing of the card', !JSON.stringify(v.body).includes('zq-card'));
      const l = await call(moduleHandler, { token: reader.token });
      assert('the list shows nothing of it either', l.statusCode === 200 && !JSON.stringify(l.body).includes('zq-card'));
      assert('no shared read touches the action rows', LOG.length > 0 && !LOG.some(s => /mathis_actions|mathis_action_items/.test(s.text)), LOG.filter(s => /mathis_action/.test(s.text)).map(s => s.text.slice(0, 80)));
      const cards = await call(actionsHandler, { token: reader.token, query: { thread: String(orig) } });
      assert('the card endpoint gives the reader none of the owner\'s cards in that conversation', !JSON.stringify(cards.body || {}).includes('zq-card'), [cards.statusCode, cards.body]);
      const one = await call(actionsHandler, { token: reader.token, query: { id: theCard.id, thread: String(orig) } });
      assert('…nor the card by its id', one.statusCode === 404 && !JSON.stringify(one.body || {}).includes('zq-card'), [one.statusCode, one.body]);
    });

    let fuId = null;
    await part('A follow-up\'s turns offer no change tool and make no card', async () => {
      const gate = actions_.intent.gate({ message: 'Create a purchase order for 10 tons of sample stone on job Sample 1', renders: RENDERS,
        threadOwned: true, shared: true, needs: null, fileCount: 0, records: null });
      assert('the gate offers nothing to a shared or seeded conversation, files included', gate.offer === false && gate.files === false, gate);
      SENT.length = 0; PROPOSED.length = 0;
      const first = await ask(reader, { message: 'Create a purchase order for 10 tons of sample stone on job Sample 1', division: 'all',
        seedFrom: orig, renders: RENDERS, turnId: turnId() });
      const mine = await q('SELECT id, seed_thread_id FROM mathis_threads WHERE company_code = $1 AND user_id = $2 ORDER BY id', [CO, reader.id]);
      fuId = mine.length ? Number(mine[mine.length - 1].id) : null;
      assert('the follow-up is answered, in a conversation of the reader\'s own that follows the shared one',
        first.statusCode === 200 && mine.length === 1 && Number(mine[0].seed_thread_id) === orig, [first.statusCode, mine]);
      const names = ((SENT[0] || {}).tools || []).map(t => t.name);
      assert('a change asked for in words: no change or filing tool offered', names.length > 0 && !names.some(n => actions_.registry.isActionTool(n)), names);
      assert('…and the context offers none', !/Change tools are offered|Filing tools are offered/.test(JSON.stringify(SENT[0] || {})));
      SENT.length = 0;
      script = (body, i) => (i === 0 ? { tools: [{ name: 'propose_purchase_order', input: { division: 'turf' } }], stop: 'tool_use' } : { text: 'Sample answer.', stop: 'end_turn' });
      let later;
      try {
        later = await ask(reader, { message: 'Yes, create that purchase order now', division: 'all', threadId: fuId, renders: RENDERS, turnId: turnId() });
      } finally { script = null; }
      const later0 = ((SENT[0] || {}).tools || []).map(t => t.name);
      assert('a later turn of it: no change tool either', later.statusCode === 200 && later0.length > 0 && !later0.some(n => actions_.registry.isActionTool(n)), later0);
      assert('…a change tool the model names anyway is refused, and no card is made',
        PROPOSED.length === 0 && !(later.body && Array.isArray(later.body.proposals) && later.body.proposals.length), [PROPOSED, later.body && later.body.proposals]);
      const rows = await q('SELECT id FROM mathis_actions WHERE company_code = $1 AND user_id = $2', [CO, reader.id]);
      assert('…and no action row exists for the reader', rows.length === 0, rows);
    });

    await part('A confirm by anyone but the card\'s owner is refused in the confirming statement (guard)', async () => {
      const own = { id: theCard.id, companyCode: CO, userId: owner.id, threadId: orig };
      const before = (await q('SELECT status, attempts FROM mathis_actions WHERE id = $1', [theCard.id]))[0];
      LOG.length = 0;
      const byReader = await actions_.store.claimConfirm(nsql, Object.assign({}, own, { userId: reader.id }));
      const claim = LOG.find(s => /UPDATE mathis_actions/.test(s.text) && /status = 'executing'/.test(s.text));
      assert('the claim is one statement whose WHERE binds the card\'s owner and its conversation',
        claim && /user_id = \$\d+/.test(claim.text) && /thread_id = \$\d+/.test(claim.text)
          && claim.params.map(String).includes(String(reader.id)) && claim.params.map(String).includes(String(orig)), claim && claim.text);
      assert('another login (who can read the conversation it is in) claims nothing', byReader === null, byReader && byReader.status);
      const fromElsewhere = fuId ? await actions_.store.claimConfirm(nsql, Object.assign({}, own, { threadId: fuId })) : 'no follow-up';
      assert('the owner from another conversation claims nothing', fromElsewhere === null, fromElsewhere && fromElsewhere.status);
      const fromFollowUp = fuId ? await actions_.store.claimConfirm(nsql, { id: theCard.id, companyCode: CO, userId: reader.id, threadId: fuId }) : 'no follow-up';
      assert('the reader from their follow-up claims nothing', fromFollowUp === null, fromFollowUp && fromFollowUp.status);
      const after = (await q('SELECT status, attempts, confirmed_by FROM mathis_actions WHERE id = $1', [theCard.id]))[0];
      assert('…and the card is as it was: proposed, no attempt, nobody\'s confirm', after.status === before.status && Number(after.attempts) === Number(before.attempts)
        && after.confirmed_by == null, after);
      const viaPage = await call(actionsHandler, { method: 'POST', token: reader.token, body: { op: 'confirm', id: theCard.id, thread: String(orig) } });
      assert('through the endpoint, the reader\'s confirm is the one answer for a card that does not exist', viaPage.statusCode === 404, [viaPage.statusCode, viaPage.body]);
      const stillThere = (await q('SELECT status FROM mathis_actions WHERE id = $1', [theCard.id]))[0];
      assert('…and changes nothing', stillThere.status === 'proposed', stillThere);
      // The owner's own claim, from its own conversation, is what claims it.
      const mine = await actions_.store.claimConfirm(nsql, own);
      assert('(the owner, from the card\'s own conversation, claims it)', mine && mine.status === 'executing' && Number(mine.confirmed_by) === owner.id, mine && mine.status);
    });
  } finally {
    actions_.propose = realPropose;
    await cleanUp().catch(e => console.log('clean-up failed:', e.message));
    await pgc.end().catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
