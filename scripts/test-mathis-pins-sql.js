#!/usr/bin/env node
'use strict';
/**
 * Pinned Mathis conversations, end to end against a real Postgres: the pin
 * and unpin POSTs and the list in api/ai/mathis-module.js, over the
 * mathis_thread_marks table in neon-schema.sql.
 *
 * Run: node scripts/test-mathis-pins-sql.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_pins_test)
 *      names the database, which must exist (owned by fct_test_user) with
 *      auth-schema.sql and neon-schema.sql loaded; this file applies both to
 *      it again, twice, the way every deploy does. It makes and removes two
 *      companies of its own (PINA, PINB) and refuses a database whose name
 *      lacks "test".
 *
 * The owner's request (2026-12-17): "add the ability to pin a conversation".
 * What it holds the endpoint to (PLAN-share §2, §7, §8.1):
 *   - a pin is one person's mark; pin and unpin are idempotent POSTs;
 *   - a pin is checked when written: only a conversation the caller can open
 *     now (their own, from this page or a window) — anything else, whoever's and however
 *     missing, is one byte-identical 404 "This conversation isn't available.";
 *   - at most 20 pins; the 21st is refused in the plan's sentence, and two
 *     tabs pinning at once cannot pass the limit between them;
 *   - the list keeps today's order and always includes the pinned ones, even
 *     when older than the newest 60 (an old page then sees them at the end);
 *   - a pin the caller cannot open now is kept, not listed and not counted;
 *     it goes only by unpin or with its conversation or person (cascade);
 *   - every statement that touches the marks carries the caller's company.
 *
 * Fixtures are invented (companies PINA/PINB, logins pn-*); nothing here
 * reaches a model or the network.
 */

const fs   = require('fs');
const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-pins';
process.env.DATABASE_URL = 'postgres://pins:test@ep-pins-test.us-east-2.aws.neon.tech/neondb';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const section = name => console.log(`\n${name}`);

// The real driver with only its HTTP hop answered by the local Postgres.
const realNeon = require('@neondatabase/serverless');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const handler = require(root('api/ai/mathis-module.js'));

const CO = 'PINA', CO2 = 'PINB';
const NOT_AVAILABLE_BODY = JSON.stringify({ error: 'This conversation isn\'t available.' });
const FULL_SENTENCE = 'You can pin up to 20 conversations. Unpin one first.';

const REAL = { error: console.error };
let quietDepth = 0;
async function quiet(fn) {
  if (quietDepth++ === 0) console.error = () => {};
  try { return await fn(); } finally { if (--quietDepth === 0) console.error = REAL.error; }
}
function mkRes() {
  const res = { statusCode: null, body: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => res;
  return res;
}

(async () => {
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_pins_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pgc = new Client({ connectionString: URL });
  await pgc.connect();
  const q = (text, values) => pgc.query(text, values).then(r => r.rows);

  // Every statement that touches the marks binds the caller's company in each
  // company_code comparison, and no other company.
  const EXPECT = { company: null, violations: [], count: 0 };
  function scopeCheck(text, params) {
    if (!/mathis_thread_marks/.test(text) || !EXPECT.company) return;
    EXPECT.count++;
    const t = text.replace(/\s+/g, ' ').trim();
    const hits = [...t.matchAll(/company_code\s*=\s*\$(\d+)/g)].map(m => params[Number(m[1]) - 1]);
    if (!(hits.length > 0 && hits.every(x => x === EXPECT.company))) EXPECT.violations.push(t.slice(0, 160));
  }
  const TX = { seen: [] };
  const LEVELS = { ReadUncommitted: 'READ UNCOMMITTED', ReadCommitted: 'READ COMMITTED', RepeatableRead: 'REPEATABLE READ', Serializable: 'SERIALIZABLE' };
  const neonRows = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  const LOG = [];
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    // sql.transaction: { queries }, run in one transaction on a connection
    // of its own, at the level the driver asks for.
    if (Array.isArray(batch.queries)) {
      for (const x of batch.queries) { scopeCheck(x.query, x.params || []); LOG.push(x.query); }
      const hd = init.headers || {};
      const asked = typeof hd.get === 'function' ? hd.get('Neon-Batch-Isolation-Level') : hd['Neon-Batch-Isolation-Level'];
      TX.seen.push(asked || null);
      const tx = new Client({ connectionString: URL });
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
    scopeCheck(query, params || []);
    LOG.push(query);
    let body, status = 200;
    try { body = JSON.stringify(neonRows(await pgc.query({ text: query, values: params, ...RAW }))); }
    catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };

  async function call({ method = 'GET', query = {}, body, token } = {}) {
    EXPECT.company = token ? String(jwt.decode(token).companyCode).toUpperCase() : null;
    const res = mkRes();
    await quiet(() => handler({ method, headers: token ? { authorization: `Bearer ${token}` } : {}, query, body }, res));
    return res;
  }
  const pin   = (token, id) => call({ method: 'POST', token, body: { action: 'pin', id } });
  const unpin = (token, id) => call({ method: 'POST', token, body: { action: 'unpin', id } });
  const list  = async token => {
    const r = await call({ token });
    return (r.body && r.body.threads) || null;
  };

  try {
    // ── The schema ───────────────────────────────────────────────────────
    section('The schema, the way every deploy applies it');
    {
      const statementsIn = file => fs.readFileSync(root(file), 'utf8')
        .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(s => s.trim()).filter(Boolean);
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      const mine = all.filter(s => /mathis_thread_marks/.test(s));
      assert('the marks section: 3 statements — the table and its two indexes, each CREATE … IF NOT EXISTS',
        mine.length === 3 && /^CREATE TABLE IF NOT EXISTS mathis_thread_marks \(/.test(mine[0])
          && /^CREATE INDEX IF NOT EXISTS idx_mathis_thread_marks_thread\s+ON mathis_thread_marks \(thread_id\)$/.test(mine[1])
          && /^CREATE INDEX IF NOT EXISTS idx_mathis_thread_marks_pins\s+ON mathis_thread_marks \(company_code, user_id\) WHERE pinned_at IS NOT NULL$/.test(mine[2]),
        mine.map(s => s.slice(0, 70)).join(' | '));
      assert('…additive and splitter-safe: no CHECK, DO block, $$, DROP, ALTER, function, trigger or comment inside a statement',
        mine.every(s => !/\bCHECK\b|\$\$|^\s*DO\b|\bDROP\b|\bALTER\b|\bFUNCTION\b|\bTRIGGER\b|--/i.test(s)));
      assert('…the plan\'s columns, keyed (user_id, thread_id), cascading from the person and the conversation',
        /user_id\s+INTEGER\s+NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/.test(mine[0])
          && /thread_id\s+BIGINT\s+NOT NULL REFERENCES mathis_threads\(id\) ON DELETE CASCADE/.test(mine[0])
          && /company_code\s+TEXT\s+NOT NULL/.test(mine[0])
          && ['pinned_at\\s+TIMESTAMPTZ', 'hidden_at\\s+TIMESTAMPTZ', 'seen_through_id\\s+BIGINT'].every(c => new RegExp(c).test(mine[0]))
          && /PRIMARY KEY \(user_id, thread_id\)/.test(mine[0]), mine[0]);
      assert('…after the conversations it references',
        all.indexOf(mine[0]) > all.findIndex(s => /^CREATE TABLE IF NOT EXISTS mathis_threads \(/.test(s)));
      let error = null;
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) {
          try { await pgc.query(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; }
        }
      }
      assert('auth-schema.sql then neon-schema.sql apply twice more, cleanly', !error, error);
    }

    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Pins A', '{turf,paving}'), ($2, 'Pins B', '{turf}')", [CO, CO2]);
    const mkUser = async (company, username, divisionRoles, role = 'level2') => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
        VALUES ($1, $2, 'x', $3, $4) RETURNING id`, [username, company, role, JSON.stringify(divisionRoles)]);
      const id = Number(r[0].id);
      return { id, token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
    };
    const U = {
      owner: await mkUser(CO, 'pn-owner', { turf: 'level2', paving: 'level3' }),
      other: await mkUser(CO, 'pn-other', { turf: 'level2' }),
      far:   await mkUser(CO2, 'pn-far', { turf: 'admin' }, 'admin'),
      brief: await mkUser(CO, 'pn-brief', { turf: 'level1' }, 'level1'),
    };
    // A conversation as the question endpoint leaves one: the thread, then
    // its first question. `age` days ago, later ones newer.
    let clock = 0;
    const mkThread = async (user, company, { division = 'all', question = 'Sample question', ageMin } = {}) => {
      const at = new Date(Date.UTC(2026, 10, 1) + (ageMin != null ? ageMin : ++clock) * 60000).toISOString();
      const t = await q(`INSERT INTO mathis_threads (company_code, user_id, division, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $4) RETURNING id`, [company, user.id, division, at]);
      const id = Number(t[0].id);
      await q("INSERT INTO mathis_messages (thread_id, role, content, division) VALUES ($1, 'user', $2, $3), ($1, 'assistant', 'Sample answer.', $3)",
        [id, `${question} ${id}`, division]);
      return id;
    };
    const marks = (userId, threadId) => q('SELECT thread_id, company_code, pinned_at FROM mathis_thread_marks WHERE user_id = $1'
      + (threadId ? ' AND thread_id = $2' : '') + ' ORDER BY thread_id', threadId ? [userId, threadId] : [userId]);
    const pinnedCount = userId => q('SELECT count(*)::int AS n FROM mathis_thread_marks WHERE user_id = $1 AND pinned_at IS NOT NULL', [userId]).then(r => r[0].n);

    // ── The method guard ─────────────────────────────────────────────────
    section('The method guard and the body');
    {
      const opt = await call({ method: 'OPTIONS' });
      assert('CORS names POST beside GET and DELETE', opt.statusCode === 200 && opt.headers['Access-Control-Allow-Methods'] === 'GET, POST, DELETE, OPTIONS',
        opt.headers['Access-Control-Allow-Methods']);
      const put = await call({ method: 'PUT', token: U.owner.token, body: { action: 'pin', id: 1 } });
      assert('PUT is still refused (405)', put.statusCode === 405, put.statusCode);
      const anon = await call({ method: 'POST', body: { action: 'pin', id: 1 } });
      assert('a pin with no sign-in is 401', anon.statusCode === 401, anon.statusCode);
      const t0 = await mkThread(U.owner, CO);
      for (const [label, body] of [['no action', { id: t0 }], ['an unknown action', { action: 'publish', id: t0 }], ['a body that is not an object', '"pin"']]) {
        const r = await call({ method: 'POST', token: U.owner.token, body });
        assert(`${label} is 400, and nothing is marked`, r.statusCode === 400 && (await marks(U.owner.id)).length === 0, JSON.stringify([r.statusCode, r.body]));
      }
      for (const bad of [undefined, 0, -3, 1.5, '12abc', true, [t0], { id: t0 }, '']) {
        const r = await pin(U.owner.token, bad);
        assert(`an id of ${JSON.stringify(bad)} is 400`, r.statusCode === 400 && r.body.error === 'id is required', JSON.stringify([r.statusCode, r.body]));
      }
      const asText = await call({ method: 'POST', token: U.owner.token, body: JSON.stringify({ action: 'pin', id: String(t0) }) });
      assert('a body sent as text and an id sent as digits both work', asText.statusCode === 200 && asText.body.id === t0 && asText.body.pinned === true,
        JSON.stringify(asText.body));
      await unpin(U.owner.token, t0);
      await q('DELETE FROM mathis_threads WHERE id = $1', [t0]);
    }

    // ── Pin and unpin ────────────────────────────────────────────────────
    section('Pin and unpin are idempotent');
    {
      const a = await mkThread(U.owner, CO, { question: 'Stone deliveries this week' });
      const r1 = await pin(U.owner.token, a);
      assert('pinning one\'s own conversation answers 200 { ok, id, pinned: true }',
        r1.statusCode === 200 && r1.body.ok === true && r1.body.id === a && r1.body.pinned === true, JSON.stringify([r1.statusCode, r1.body]));
      const m1 = await marks(U.owner.id, a);
      assert('…one mark, in the caller\'s company, with a pinned time', m1.length === 1 && m1[0].company_code === CO && m1[0].pinned_at, JSON.stringify(m1));
      await new Promise(r => setTimeout(r, 20));
      const r2 = await pin(U.owner.token, a);
      const m2 = await marks(U.owner.id, a);
      assert('pinning it again: 200, still one mark, its first pinned time kept',
        r2.statusCode === 200 && r2.body.pinned === true && m2.length === 1 && +m2[0].pinned_at === +m1[0].pinned_at, JSON.stringify(m2));
      const l1 = await list(U.owner.token);
      assert('the list says it is pinned', l1 && l1.find(t => t.id === a) && l1.find(t => t.id === a).pinned === true, JSON.stringify(l1));
      const u1 = await unpin(U.owner.token, a);
      const m3 = await marks(U.owner.id, a);
      assert('unpinning: 200 { ok, id, pinned: false }, the pin gone',
        u1.statusCode === 200 && u1.body.pinned === false && u1.body.id === a && m3.length === 1 && m3[0].pinned_at === null, JSON.stringify([u1.body, m3]));
      const u2 = await unpin(U.owner.token, a);
      assert('unpinning again: 200, nothing changes', u2.statusCode === 200 && u2.body.pinned === false && (await marks(U.owner.id, a))[0].pinned_at === null);
      const never = await mkThread(U.owner, CO);
      const u3 = await unpin(U.owner.token, never);
      assert('unpinning one never pinned: 200, and no mark made', u3.statusCode === 200 && (await marks(U.owner.id, never)).length === 0);
      const l2 = await list(U.owner.token);
      assert('…and the list says neither is pinned', l2 && [a, never].every(id => l2.find(t => t.id === id) && l2.find(t => t.id === id).pinned === false));
      const r3 = await pin(U.owner.token, a);
      assert('pinned again after an unpin', r3.statusCode === 200 && (await marks(U.owner.id, a))[0].pinned_at !== null);
      assert('another person\'s list is untouched by it', ((await list(U.other.token)) || []).every(t => t.id !== a));
      await q('DELETE FROM mathis_threads WHERE user_id = $1', [U.owner.id]);
    }

    // ── The one 404 ──────────────────────────────────────────────────────
    section('A conversation the caller cannot open: one 404, byte for byte');
    {
      const mine   = await mkThread(U.owner, CO);
      const theirs = await mkThread(U.other, CO);
      const farOff = await mkThread(U.far, CO2);
      const panel  = await mkThread(U.owner, CO, { division: 'paving' });
      const personal = await mkThread(U.owner, CO, { division: null });
      const forgotten = await mkThread(U.owner, CO);
      await q('DELETE FROM mathis_threads WHERE id = $1', [forgotten]);
      const missing = Number((await q('SELECT COALESCE(max(id), 0) + 1000 AS n FROM mathis_threads'))[0].n);
      const cases = [
        ['somebody else\'s in the same company', U.owner, theirs],
        ['another company\'s', U.owner, farOff],
        ['one that does not exist', U.owner, missing],
        ['one forgotten', U.owner, forgotten],
        ['the owner\'s own, asked by another company\'s login', U.far, mine],
        ['the owner\'s own window chat, asked by another company\'s login', U.far, panel],
      ];
      const bodies = new Set();
      for (const [label, who, id] of cases) {
        for (const act of ['pin', 'unpin']) {
          const r = await call({ method: 'POST', token: who.token, body: { action: act, id } });
          bodies.add(JSON.stringify(r.body));
          assert(`${act} ${label}: 404 "This conversation isn't available."`, r.statusCode === 404 && JSON.stringify(r.body) === NOT_AVAILABLE_BODY,
            JSON.stringify([r.statusCode, r.body]));
        }
      }
      assert('…every one of them the same body, byte for byte', bodies.size === 1 && [...bodies][0] === NOT_AVAILABLE_BODY, [...bodies].join(' / '));
      const stray = await q('SELECT count(*)::int AS n FROM mathis_thread_marks WHERE thread_id = ANY($1)', [[theirs, farOff, panel, personal]]);
      assert('…and not one mark was written for any of them', stray[0].n === 0, JSON.stringify(stray));
      const owned = await pin(U.owner.token, mine);
      assert('while the caller\'s own from this page pins', owned.statusCode === 200);
      // The page lists the caller's window chats now (part 2), so they pin.
      const ownPanel = await pin(U.owner.token, panel);
      const ownPersonal = await pin(U.owner.token, personal);
      assert('…and so do the caller\'s own from a division window and a personal page (the page lists them now)',
        ownPanel.statusCode === 200 && ownPersonal.statusCode === 200, JSON.stringify([ownPanel.body, ownPersonal.body]));
      const old = await call({ query: { id: String(theirs) }, token: U.owner.token });
      assert('the older owner call GET ?id keeps its own 404 words', old.statusCode === 404 && old.body.error === 'Conversation not found.', JSON.stringify(old.body));
      await q('DELETE FROM mathis_threads WHERE user_id = ANY($1)', [[U.owner.id, U.other.id, U.far.id]]);
    }

    // ── The list ─────────────────────────────────────────────────────────
    section('The list: today\'s order, and every pinned one in it');
    {
      // Thread 1 is the oldest; 70 in all.
      const ids = [];
      for (let i = 0; i < 70; i++) ids.push(await mkThread(U.owner, CO));
      const newestFirst = ids.slice().reverse();
      const before = await list(U.owner.token);
      assert('with nothing pinned: the newest 60, newest first, each with pinned: false',
        before && before.length === 60 && JSON.stringify(before.map(t => t.id)) === JSON.stringify(newestFirst.slice(0, 60))
          && before.every(t => t.pinned === false), before && before.length);
      assert('…each with exactly the fields it had, and pinned', before && before.every(t => Object.keys(t).sort().join() === 'id,pinned,questions,title,updatedAt'),
        before && JSON.stringify(Object.keys(before[0])));
      // Pinned while it was listed, then pushed past the newest 60 by newer ones.
      const oldPinned = [ids[0], ids[3], ids[5]];
      for (const id of oldPinned) assert(`pin ${id}`, (await pin(U.owner.token, id)).statusCode === 200);
      const newPinned = newestFirst[2];
      await pin(U.owner.token, newPinned);
      const after = await list(U.owner.token);
      const expectIds = newestFirst.slice(0, 60).concat([ids[5], ids[3], ids[0]]);
      assert('a pinned conversation older than the newest 60 is still listed: 63 in all',
        after && after.length === 63, after && after.length);
      assert('…in today\'s order: the newest 60 exactly as before, the older pinned ones after them, newest first',
        after && JSON.stringify(after.map(t => t.id)) === JSON.stringify(expectIds), after && JSON.stringify(after.map(t => t.id).slice(55)));
      assert('…the four pinned say so and no other does',
        after && after.filter(t => t.pinned).map(t => t.id).sort().join() === oldPinned.concat([newPinned]).sort().join()
          && after.every(t => typeof t.pinned === 'boolean'));
      // An old page reads only id, title, questions and updatedAt: the same
      // list, with the old pinned ones at the end.
      const oldView = after.map(t => ({ id: t.id, title: t.title, questions: t.questions, updatedAt: t.updatedAt }));
      const beforeView = before.map(t => ({ id: t.id, title: t.title, questions: t.questions, updatedAt: t.updatedAt }));
      assert('a page from before pins sees exactly its old list, with the 3 older pinned ones added at the end',
        JSON.stringify(oldView.slice(0, 60)) === JSON.stringify(beforeView) && oldView.slice(60).every(t => oldPinned.includes(t.id)));
      // Up to 20 older pinned: 80 at most.
      for (let i = 0; i < 9; i++) ids.unshift(await mkThread(U.owner, CO, { ageMin: -100 - i }));
      const newest60 = newestFirst.slice(0, 60);
      const older = ids.filter(id => !newest60.includes(id) && !oldPinned.includes(id));
      assert('(16 more older ones to pin)', older.length === 16, older.length);
      for (const id of older) await pin(U.owner.token, id);
      const full = await list(U.owner.token);
      const pinnedNow = await pinnedCount(U.owner.id);
      assert('with 20 pinned, 19 of them older than the newest 60: 79 listed, and never more than 80',
        pinnedNow === 20 && full && full.length === 79 && full.length <= handler.LIST_LIMIT + handler.PIN_LIMIT, JSON.stringify([pinnedNow, full && full.length]));
      const tail = full.slice(60);
      const sortedTail = tail.slice().sort((x, y) => (Date.parse(y.updatedAt) - Date.parse(x.updatedAt)) || (y.id - x.id));
      assert('…the older ones at the end, all pinned, in the same newest-first order',
        tail.every(t => t.pinned) && JSON.stringify(tail.map(t => t.id)) === JSON.stringify(sortedTail.map(t => t.id)));
      // A conversation with no question yet is never listed, pinned or not.
      const empty = Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, U.owner.id]))[0].id);
      const l3 = await list(U.owner.token);
      assert('a conversation with no words is not listed', l3 && !l3.some(t => t.id === empty));
      assert('the list read binds the caller\'s company in every comparison', EXPECT.violations.length === 0, EXPECT.violations.join(' | '));
    }

    // ── The limit ────────────────────────────────────────────────────────
    section('At most 20 pins');
    {
      const extra = await mkThread(U.owner, CO);
      const r = await pin(U.owner.token, extra);
      assert('the 21st is refused (409) in the plan\'s words', r.statusCode === 409 && r.body.error === FULL_SENTENCE, JSON.stringify([r.statusCode, r.body]));
      assert('…and nothing about it is stored', (await marks(U.owner.id, extra)).length === 0 && (await pinnedCount(U.owner.id)) === 20);
      const some = (await marks(U.owner.id)).find(m => m.pinned_at);
      const again = await pin(U.owner.token, Number(some.thread_id));
      assert('pinning one of the 20 again is still fine (it does not count itself)', again.statusCode === 200 && again.body.pinned === true);
      await unpin(U.owner.token, Number(some.thread_id));
      const now = await pin(U.owner.token, extra);
      assert('after an unpin the 21st pins', now.statusCode === 200 && (await pinnedCount(U.owner.id)) === 20);
      // Two tabs (five, here) pinning at once with 18 pinned: two get in.
      await unpin(U.owner.token, extra);
      await unpin(U.owner.token, Number((await marks(U.owner.id)).find(m => m.pinned_at).thread_id));
      assert('(18 pinned to start the race)', (await pinnedCount(U.owner.id)) === 18);
      const racers = [];
      for (let i = 0; i < 5; i++) racers.push(await mkThread(U.owner, CO));
      TX.seen.length = 0;
      const results = await Promise.all(racers.map(id => pin(U.owner.token, id)));
      const codes = results.map(x => x.statusCode).sort().join();
      assert('five pins sent at once with 18 pinned: exactly two pin, three are refused, 20 pinned after',
        codes === '200,200,409,409,409' && (await pinnedCount(U.owner.id)) === 20, JSON.stringify([codes, await pinnedCount(U.owner.id)]));
      assert('…each pin ran in a READ COMMITTED transaction (the count read after the lock)', TX.seen.length === 5 && TX.seen.every(x => x === 'ReadCommitted'), JSON.stringify(TX.seen));
      // Another person's pins are their own count.
      const hers = await mkThread(U.other, CO);
      assert('another person in the company still pins: the limit is per person', (await pin(U.other.token, hers)).statusCode === 200);
    }

    // ── Kept when it cannot be opened ────────────────────────────────────
    section('A pin the caller cannot open now is kept, not listed, not counted');
    {
      // A mark on somebody else's conversation, as a pin on a conversation
      // shared and then unshared will be: written here directly.
      const foreign = await mkThread(U.other, CO, { question: 'Shared then unshared' });
      await q('INSERT INTO mathis_thread_marks (user_id, thread_id, company_code, pinned_at) VALUES ($1, $2, $3, NOW())', [U.owner.id, foreign, CO]);
      const l = await list(U.owner.token);
      assert('it is not listed', l && !l.some(t => t.id === foreign));
      const mark = await marks(U.owner.id, foreign);
      assert('…and the read left it as it was', mark.length === 1 && mark[0].pinned_at !== null);
      const freed = (await marks(U.owner.id)).find(m => m.pinned_at && Number(m.thread_id) !== foreign);
      await unpin(U.owner.token, Number(freed.thread_id));
      const fresh = await mkThread(U.owner, CO);
      const r = await pin(U.owner.token, fresh);
      assert('it does not count: with 19 own pinned and this one, a 20th own pin goes in',
        r.statusCode === 200 && (await pinnedCount(U.owner.id)) === 21, JSON.stringify([r.statusCode, await pinnedCount(U.owner.id)]));
      const u = await unpin(U.owner.token, foreign);
      assert('unpinning it is the one 404 (it cannot be opened), and it stays', u.statusCode === 404 && JSON.stringify(u.body) === NOT_AVAILABLE_BODY
        && (await marks(U.owner.id, foreign))[0].pinned_at !== null);
      const p = await pin(U.owner.token, foreign);
      assert('…so is pinning it', p.statusCode === 404 && JSON.stringify(p.body) === NOT_AVAILABLE_BODY);
      await q('DELETE FROM mathis_thread_marks WHERE user_id = $1 AND thread_id = $2', [U.owner.id, foreign]);
    }

    // ── Cascades ─────────────────────────────────────────────────────────
    section('A pin goes with its conversation or its person');
    {
      const t = (await marks(U.owner.id)).find(m => m.pinned_at);
      const gone = await call({ method: 'DELETE', query: { id: String(t.thread_id) }, token: U.owner.token });
      assert('forgetting a pinned conversation (DELETE ?id) answers as before', gone.statusCode === 200 && gone.body.ok === true, JSON.stringify(gone.body));
      assert('…and its mark goes with it', (await q('SELECT count(*)::int AS n FROM mathis_thread_marks WHERE thread_id = $1', [t.thread_id]))[0].n === 0);
      assert('…so it is no longer listed', !((await list(U.owner.token)) || []).some(x => x.id === Number(t.thread_id)));
      const bt = await mkThread(U.brief, CO);
      await pin(U.brief.token, bt);
      assert('(a person with a pin)', (await pinnedCount(U.brief.id)) === 1);
      await q('DELETE FROM users WHERE id = $1', [U.brief.id]);
      assert('deleting the person deletes their marks', (await q('SELECT count(*)::int AS n FROM mathis_thread_marks WHERE user_id = $1', [U.brief.id]))[0].n === 0);
    }

    section('Company scope');
    assert('every statement that touched the marks bound the caller\'s company, and only it',
      EXPECT.count > 10 && EXPECT.violations.length === 0, `${EXPECT.count} checked; ` + EXPECT.violations.join(' | '));
    assert('no statement ever deleted a mark', !LOG.some(s => /DELETE FROM mathis_thread_marks/.test(s)));
  } finally {
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q("DELETE FROM users WHERE username LIKE 'pn-%'").catch(() => {});
    await pgc.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
