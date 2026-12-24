#!/usr/bin/env node
'use strict';
/**
 * Sharing a Mathis conversation (sharing, PR 4), end to end against a real
 * Postgres: the share, update, advance, unshare, hide and seen POSTs, the
 * ?shared=N, ?shared=count, ?people and ?shareTargets reads and the list in
 * api/ai/mathis-module.js, over the MATHIS SHARES tables in neon-schema.sql
 * and the sharing functions in api/lib/mathis-share.js.
 *
 * Run: node scripts/test-mathis-share-sql.js
 *      PG_TEST_URL (default postgres://fct_test_user:test@127.0.0.1:5432/fct_share_test)
 *      names the database, which must exist (owned by fct_test_user) with
 *      auth-schema.sql and neon-schema.sql loaded; this file applies both to
 *      it again, twice, the way every deploy does. It makes and removes two
 *      companies of its own (SHRA, SHRB) and refuses a database whose name
 *      lacks "test". One suite at a time.
 *
 * What it holds the endpoint to (PLAN-share §3, §4.5-4.10, §6, §7, §8.1):
 *   - who can find a conversation (the audience: named people, a division
 *     from a level, the whole company from a level, chosen only by a company
 *     admin as the library decides one), the JavaScript and SQL rules agreeing
 *     over a grid of logins;
 *   - what each reader is shown: pairs in order up to the first one their
 *     own access does not clear, nothing past an untracked answer, a
 *     question only with its answer, nothing after the owner's mark;
 *   - reads in two phases, words only of what was cleared, the audience
 *     repeated in the words' own statement;
 *   - every write the owner's, behind a lock, compare-and-set, re-checked
 *     against the owner's access now when it widens, limited, audited;
 *   - one 404 body for everything that cannot be opened or changed;
 *   - nothing shared or read of anyone else's on a preview deploy.
 *
 * Fixtures are invented (companies SHRA/SHRB, logins sh-*, "Sample" words);
 * nothing here reaches a model or the network.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-mathis-share';
process.env.DATABASE_URL = 'postgres://share:test@ep-share-test.us-east-2.aws.neon.tech/neondb';
delete process.env.VERCEL_ENV;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}
const section = name => console.log(`\n${name}`);
// One part of the suite: its name, then its checks; a part that throws is a
// failure of its own and the rest still run.
async function part(name, fn) {
  section(name);
  try { await fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)); }
}

const realNeon = require('@neondatabase/serverless');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const handler = require(root('api/ai/mathis-module.js'));
const share = require(root('api/lib/mathis-share.js'));
const auth = require(root('api/lib/auth.js'));
const mctx = require(root('api/lib/mathis-context.js'));
const library = require(root('api/lib/mathis-library.js'));
const HAS = typeof share.shareAction === 'function' && typeof share.cutFor === 'function';

const CO = 'SHRA', CO2 = 'SHRB';
const NOT_AVAILABLE_BODY = JSON.stringify({ error: 'This conversation isn\'t available.' });
const W = {
  STALE: 'This changed in another tab — reopen it.',
  NO_PERSON: 'No such person in your company.',
  NO_COMPANY: 'You can\'t share with everyone in the company. Choose who can read it again.',
  NO_DIVISION: 'You can\'t share with that division at that level. Choose who can read it again.',
  OFF: 'Sharing is off on a test copy.',
  PEOPLE_MAX: 'You can share a conversation with at most 50 people.',
  PER_CALL: 'Add at most 25 people at a time.',
  CHANGES: 'Too many sharing changes in the last hour. Try again later.',
  LOOKUPS: 'Too many name searches today. Try again tomorrow.',
};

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

// The block as first pushed: frozen. A later change is an ADD COLUMN or a new
// index after it, never an edit of this text (the deploy's CREATE TABLE IF
// NOT EXISTS would never apply one).
const FROZEN = [
  `CREATE TABLE IF NOT EXISTS mathis_thread_shares (
    id                  BIGSERIAL     PRIMARY KEY,
    thread_id           BIGINT        NOT NULL UNIQUE REFERENCES mathis_threads(id) ON DELETE CASCADE,
    company_code        TEXT          NOT NULL REFERENCES companies(code) ON DELETE CASCADE,
    owner_id            INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    visibility          TEXT          NOT NULL DEFAULT 'people',
    division            TEXT,
    min_level           TEXT          NOT NULL DEFAULT 'basic',
    through_turn        INTEGER       NOT NULL,
    through_message_id  BIGINT        NOT NULL,
    version             INTEGER       NOT NULL DEFAULT 1,
    shared_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW()
)`,
  `CREATE INDEX IF NOT EXISTS idx_mathis_thread_shares_audience
    ON mathis_thread_shares (company_code, visibility, division)`,
  `CREATE TABLE IF NOT EXISTS mathis_thread_people (
    share_id      BIGINT        NOT NULL REFERENCES mathis_thread_shares(id) ON DELETE CASCADE,
    thread_id     BIGINT        NOT NULL REFERENCES mathis_threads(id) ON DELETE CASCADE,
    user_id       INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    company_code  TEXT          NOT NULL,
    added_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (share_id, user_id)
)`,
  `CREATE INDEX IF NOT EXISTS idx_mathis_thread_people_user
    ON mathis_thread_people (company_code, user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_mathis_thread_people_thread
    ON mathis_thread_people (thread_id)`,
  `CREATE TABLE IF NOT EXISTS mathis_share_audit (
    id            BIGSERIAL     PRIMARY KEY,
    company_code  TEXT          NOT NULL,
    thread_id     BIGINT,
    actor_id      INTEGER,
    action        TEXT          NOT NULL,
    detail        JSONB,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
)`,
  `CREATE INDEX IF NOT EXISTS idx_mathis_share_audit_actor
    ON mathis_share_audit (company_code, actor_id, created_at DESC)`,
  'REVOKE UPDATE, DELETE, TRUNCATE ON mathis_share_audit FROM CURRENT_USER',
  'CREATE OR REPLACE RULE mathis_share_audit_no_update AS ON UPDATE TO mathis_share_audit DO INSTEAD NOTHING',
  'CREATE OR REPLACE RULE mathis_share_audit_no_delete AS ON DELETE TO mathis_share_audit DO INSTEAD NOTHING',
  'ALTER TABLE mathis_usage ADD COLUMN IF NOT EXISTS people_lookups INTEGER NOT NULL DEFAULT 0',
];
const squash = s => s.replace(/\s+/g, ' ').trim();

(async () => {
  const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_share_test';
  const dbName = (URL.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  const pgc = new Client({ connectionString: URL });
  await pgc.connect();
  const q = (text, values) => pgc.query(text, values).then(r => r.rows);

  // Every statement that touches a sharing table or the marks binds the
  // caller's company in each company_code comparison, and no other company.
  const EXPECT = { company: null, violations: [], count: 0 };
  function scopeCheck(text, params) {
    if (!/mathis_thread_shares|mathis_thread_people|mathis_share_audit|mathis_thread_marks/.test(text) || !EXPECT.company) return;
    EXPECT.count++;
    const t = text.replace(/\s+/g, ' ').trim();
    const hits = [...t.matchAll(/company_code\s*=\s*\$(\d+)/g)].map(m => params[Number(m[1]) - 1]);
    if (!(hits.length > 0 && hits.every(x => x === EXPECT.company))) EXPECT.violations.push(t.slice(0, 160));
  }
  const LEVELS = { ReadUncommitted: 'READ UNCOMMITTED', ReadCommitted: 'READ COMMITTED', RepeatableRead: 'REPEATABLE READ', Serializable: 'SERIALIZABLE' };
  const neonRows = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  const LOG = [];
  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    if (Array.isArray(batch.queries)) {
      for (const x of batch.queries) { scopeCheck(x.query, x.params || []); LOG.push({ text: x.query, params: x.params || [] }); }
      const hd = init.headers || {};
      const asked = typeof hd.get === 'function' ? hd.get('Neon-Batch-Isolation-Level') : hd['Neon-Batch-Isolation-Level'];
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
    LOG.push({ text: query, params: params || [] });
    let body, status = 200;
    try { body = JSON.stringify(neonRows(await pgc.query({ text: query, values: params, ...RAW }))); }
    catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };
  const nsql = realNeon.neon(process.env.DATABASE_URL);

  async function call({ method = 'GET', query = {}, body, token } = {}) {
    EXPECT.company = token ? String(jwt.decode(token).companyCode).toUpperCase() : null;
    const res = mkRes();
    await quiet(() => handler({ method, headers: token ? { authorization: `Bearer ${token}` } : {}, query, body }, res));
    return res;
  }
  const NOT_FOUND = new Set();
  const post = (u, body) => call({ method: 'POST', token: u.token, body });
  const shareIt = (u, id, turns, extra = {}) => post(u, Object.assign({ action: 'share', id, turns }, extra));
  const open = async (u, id) => {
    const r = await call({ token: u.token, query: { shared: String(id) } });
    if (r.statusCode === 404) NOT_FOUND.add(JSON.stringify(r.body));
    return r;
  };
  const listFor = u => call({ token: u.token });
  const countFor = async u => (await call({ token: u.token, query: { shared: 'count' } })).body;
  const ownView = (u, id) => call({ token: u.token, query: { id: String(id) } });
  const is404 = r => r.statusCode === 404 && JSON.stringify(r.body) === NOT_AVAILABLE_BODY;
  const sharedWith = async u => { const r = await listFor(u); return (r.body && r.body.sharedWithMe) || null; };
  const words = r => JSON.stringify((r.body && r.body.messages) || []);

  try {
    // ── The schema ───────────────────────────────────────────────────────
    section('The schema, the way every deploy applies it');
    const statementsIn = file => fs.readFileSync(root(file), 'utf8')
      .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
      .split(';').map(s => s.trim()).filter(Boolean);
    const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
    {
      const mine = all.filter(s => /mathis_thread_shares|mathis_thread_people|mathis_share_audit|people_lookups/.test(s));
      assert('the MATHIS SHARES block is exactly the first-pushed statements, unchanged, in order',
        mine.length === FROZEN.length && mine.every((s, i) => squash(s) === squash(FROZEN[i])),
        mine.map(s => squash(s).slice(0, 60)).join(' | '));
      assert('…additive and splitter-safe: no CHECK, DO block, $$, DROP, function, trigger or comment inside a statement',
        mine.every(s => !/\bCHECK\b|\$\$|^\s*DO\b|\bDROP\b|\bFUNCTION\b|\bTRIGGER\b|--/i.test(s)));
      const at = re => all.findIndex(s => re.test(s));
      assert('…after the conversations, the people and mathis_usage it refers to',
        at(/^CREATE TABLE IF NOT EXISTS mathis_thread_shares/) > at(/^CREATE TABLE IF NOT EXISTS mathis_usage/)
          && at(/^CREATE TABLE IF NOT EXISTS mathis_thread_shares/) > at(/^CREATE TABLE IF NOT EXISTS mathis_threads \(/));
      const raw = fs.readFileSync(root('neon-schema.sql'), 'utf8');
      const block = raw.slice(raw.indexOf('-- MATHIS SHARES'), raw.indexOf('-- MATHIS GAPS'));
      assert('…and no semicolon in its comments (the deploy splits on every one)',
        block.length > 100 && block.split('\n').filter(l => l.trim().startsWith('--')).every(l => !l.includes(';')));
      assert('the marks block no longer says nothing writes hidden_at and seen_through_id', !/nothing writes them yet/.test(raw));
      let error = null;
      for (const s of FROZEN) { try { await pgc.query(s); } catch (e) { error = `frozen: ${e.message}`; } }
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) {
          try { await pgc.query(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; }
        }
      }
      assert('over a database already holding the first-pushed block, auth-schema.sql then neon-schema.sql apply twice more, cleanly', !error, error);
      const cols = await q("SELECT column_name FROM information_schema.columns WHERE table_name = 'mathis_usage' AND column_name = 'people_lookups'");
      assert('mathis_usage has people_lookups', cols.length === 1);
    }
    if (!HAS) {
      assert('api/lib/mathis-share.js has the sharing functions (shareAction, cutFor)', false, Object.keys(share).join(','));
    }

    // ── The audit is append-only ─────────────────────────────────────────
    await part('The audit table keeps every row', async () => {
      const [{ id }] = await q("INSERT INTO mathis_share_audit (company_code, action, detail) VALUES ('ZZAUD', 'share', '{\"n\":1}') RETURNING id");
      let upd = null, del = null, trunc = null;
      try { upd = (await pgc.query("UPDATE mathis_share_audit SET action = 'changed' WHERE id = $1", [id])).rowCount; } catch (e) { upd = 'error'; }
      try { del = (await pgc.query('DELETE FROM mathis_share_audit WHERE id = $1', [id])).rowCount; } catch (e) { del = 'error'; }
      const after = await q('SELECT action FROM mathis_share_audit WHERE id = $1', [id]);
      assert('an UPDATE changes nothing (refused, or 0 rows)', (upd === 0 || upd === 'error') && after[0] && after[0].action === 'share', [upd, after]);
      assert('a DELETE removes nothing (refused, or 0 rows)', (del === 0 || del === 'error') && after.length === 1, del);
      const [{ rolsuper }] = await q('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
      if (rolsuper) console.log('  (TRUNCATE not tried: this role is a superuser)');
      else {
        try { await pgc.query('TRUNCATE mathis_share_audit'); trunc = 'ran'; } catch (e) { trunc = e.message; }
        assert('TRUNCATE is refused for the app\'s own role', /permission denied/.test(String(trunc)), trunc);
      }
    });

    // ── Companies and logins ─────────────────────────────────────────────
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]);
    await q("DELETE FROM users WHERE username LIKE 'sh-%'");
    await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Share A', $3), ($2, 'Share B', '{turf}')`,
      [CO, CO2, ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking', 'intercompany', 'executive', 'payroll', 'purchase_orders', 'timesheet']]);
    const EVERY = {};
    for (const d of ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking', 'intercompany', 'executive', 'scheduler', 'fuel_admin', 'purchase_orders', 'safety']) EVERY[d] = 'admin';
    EVERY.payroll = 'level3';
    const mkUser = async (company, username, divisionRoles, role = 'level2', platform = false) => {
      const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`, [username, company, role, divisionRoles ? JSON.stringify(divisionRoles) : null, platform]);
      const id = Number(r[0].id);
      return { id, username, company, token: jwt.sign({ userId: id, username, companyCode: company }, process.env.JWT_SECRET) };
    };
    // A login's access as requireAuth lays it over the token, re-read now.
    const authzOf = async u => {
      const access = await auth.currentAccess(nsql, { userId: u.id, companyCode: u.company });
      return mctx.authzFrom(Object.assign({ userId: u.id, username: u.username, companyCode: u.company }, access));
    };
    const U = {
      host:      await mkUser(CO, 'sh-host', EVERY, 'admin'),
      owner:     await mkUser(CO, 'sh-owner', { turf: 'level3', paving: 'level2' }, 'level3'),
      boss:      await mkUser(CO, 'sh-boss', EVERY, 'admin'),
      plat:      await mkUser(CO, 'sh-plat', null, 'admin', true),
      coadmin:   await mkUser(CO, 'sh-coadmin', EVERY, 'admin'),
      turfadmin: await mkUser(CO, 'sh-turfadmin', { turf: 'admin' }, 'level2'),
      roleadmin: await mkUser(CO, 'sh-roleadmin', { turf: 'level2' }, 'admin'),
      t3:        await mkUser(CO, 'sh-t3', { turf: 'level3' }, 'level3'),
      t2:        await mkUser(CO, 'sh-t2', { turf: 'level2' }, 'level2'),
      t1:        await mkUser(CO, 'sh-t1', { turf: 'level1' }, 'level1'),
      tsales:    await mkUser(CO, 'sh-tsales', { turf: 'sales' }, 'level1'),
      p2:        await mkUser(CO, 'sh-p2', { paving: 'level2' }, 'level2'),
      p2x:       await mkUser(CO, 'sh-p2x', { paving: 'level2', executive: 'level1' }, 'level2'),
      ksales:    await mkUser(CO, 'sh-ksales', { kiewit: 'sales' }, 'level1'),
      payappr:   await mkUser(CO, 'sh-payappr', { payroll: 'level3' }, 'level3'),
      paycoder:  await mkUser(CO, 'sh-paycoder', { payroll: 'level2' }, 'level2'),
      cp:        await mkUser(CO, 'sh-cp', { purchase_orders: 'level2' }, 'level2'),
      field:     await mkUser(CO, 'sh-field', { timesheet: 'level1' }, 'level1'),
      far:       await mkUser(CO2, 'sh-far', { turf: 'admin' }, 'admin'),
      farhost:   await mkUser(CO2, 'sh-farhost', { turf: 'admin' }, 'admin'),
    };
    const GRID = ['plat', 'coadmin', 'turfadmin', 'roleadmin', 't3', 't2', 't1', 'tsales', 'p2', 'p2x', 'ksales', 'payappr', 'paycoder', 'cp', 'field', 'far'];
    const CROWD = [];
    for (let i = 1; i <= 56; i++) CROWD.push(await mkUser(CO, `sh-crowd-${String(i).padStart(2, '0')}`, { turf: 'level1' }, 'level1'));

    // A conversation as the question endpoint leaves one: each turn tracked
    // (turn_no, sources_recorded, the ledger version) unless tracked: false,
    // with its keys on the question (ref scan) and the answer (ref d0).
    const VER = `ver:${share.LEDGER_VERSION || 1}`;
    let canary = 0;
    const said = () => `Sample words ${++canary}-zq`;
    async function addTurns(tid, company, turns) {
      for (const tr of turns) {
        const tracked = tr.tracked !== false;
        let no = null;
        if (tracked) no = (await q('UPDATE mathis_threads SET turns = turns + 1, updated_at = NOW() WHERE id = $1 RETURNING turns', [tid]))[0].turns;
        tr.q = tr.q || said(); tr.a = tr.a || said();
        const ids = [];
        for (const [role, content] of [['user', tr.q], ['assistant', tr.a]]) {
          const r = await q(`INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded)
            VALUES ($1, $2, $3, 'all', $4, $5) RETURNING id`, [tid, role, content, no, tracked]);
          ids.push(Number(r[0].id));
        }
        if (tracked) {
          const rec = [[ids[0], 'ver', VER, null], [ids[1], 'ver', VER, null]];
          for (const k of tr.qKeys || []) rec.push([ids[0], k.ref || 'scan', k.key, k.detail || null]);
          for (const k of tr.aKeys || []) rec.push([ids[1], k.ref || 'd0', k.key, k.detail || null]);
          for (const [mid, ref, key, detail] of rec) {
            await q('INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key, detail) VALUES ($1, $2, $3, $4, $5, $6)',
              [mid, tid, company, ref, key, detail ? JSON.stringify(detail) : null]);
          }
        }
        tr.ids = ids;
      }
      return turns;
    }
    async function mkConv(owner, turns = [{}], { company = CO, division = 'all' } = {}) {
      const t = await q('INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, $3) RETURNING id', [company, owner.id, division]);
      const tid = Number(t[0].id);
      await addTurns(tid, company, turns);
      return tid;
    }
    let owners = 0;
    // A fresh owner (Turf level 3, Paving level 2) for each part, so no part
    // meets another's hourly limit on sharing changes.
    const newOwner = async () => mkUser(CO, `sh-owner-${++owners}`, { turf: 'level3', paving: 'level2' }, 'level3');
    const turnsOf = async tid => (await q('SELECT turns FROM mathis_threads WHERE id = $1', [tid]))[0].turns;
    const shareRow = async tid => (await q('SELECT * FROM mathis_thread_shares WHERE thread_id = $1', [tid]))[0] || null;
    const peopleOn = async tid => (await q('SELECT user_id FROM mathis_thread_people WHERE thread_id = $1 ORDER BY user_id', [tid])).map(r => Number(r.user_id));
    const audits = async (tid, action) => q('SELECT action, detail, actor_id, company_code FROM mathis_share_audit WHERE thread_id = $1'
      + (action ? ' AND action = $2' : '') + ' ORDER BY id', action ? [tid, action] : [tid]);
    const markOf = async (u, tid) => (await q('SELECT * FROM mathis_thread_marks WHERE user_id = $1 AND thread_id = $2', [u.id, tid]))[0] || null;
    // A share the owner makes through the endpoint, at the conversation's turns now.
    const shareNow = async (owner, tid, extra) => shareIt(owner, tid, await turnsOf(tid), extra);

    // ── The audience: who can find a conversation ───────────────────────
    await part('The audience: the JavaScript and SQL rules agree over a grid of logins and targets', async () => {
      const TARGETS = [];
      const addTarget = async (label, visibility, division, minLevel, people = [], owner = U.host, company = CO) => {
        const tid = await mkConv(owner, [{}], { company });
        const [row] = await q(`INSERT INTO mathis_thread_shares (thread_id, company_code, owner_id, visibility, division, min_level, through_turn, through_message_id)
          VALUES ($1, $2, $3, $4, $5, $6, 1, 0) RETURNING *`, [tid, company, owner.id, visibility, division, minLevel]);
        for (const p of people) await q('INSERT INTO mathis_thread_people (share_id, thread_id, user_id, company_code) VALUES ($1, $2, $3, $4)', [row.id, tid, p.id, company]);
        TARGETS.push({ label, row, people: people.map(p => p.id) });
      };
      await addTarget('people: Turf level 2 and field only', 'people', null, 'basic', [U.t2, U.field]);
      for (const d of ['turf', 'paving', 'kiewit', 'executive', 'payroll', 'purchase_orders', 'timesheet', 'quarry']) {
        for (const l of ['sales', 'basic', 'full']) await addTarget(`division ${d} from ${l}`, 'division', d, l);
      }
      for (const l of ['sales', 'basic', 'full']) await addTarget(`company from ${l}`, 'company', null, l);
      await addTarget('Paving from level 1, and Turf level 1 by name', 'division', 'paving', 'basic', [U.t1]);
      await addTarget('the company from level 3, and Turf sales by name', 'company', null, 'full', [U.tsales]);
      await addTarget('another company\'s, for its whole company', 'company', null, 'sales', [], U.farhost, CO2);
      await addTarget('the reader\'s own (Turf level 3 shares with Turf)', 'division', 'turf', 'sales', [], U.t3);
      const ids = TARGETS.map(t => Number(t.row.id));
      const mismatch = [];
      const who = {};
      for (const name of GRID) {
        const R = await authzOf(U[name]);
        const js = TARGETS.filter(t => share.inAudience(t.row, t.people, R)).map(t => Number(t.row.id)).sort((a, b) => a - b);
        const { F, runF } = share._share;
        const rows = await runF(nsql, F`SELECT sh.id FROM mathis_thread_shares sh WHERE sh.id = ANY(${ids}::bigint[]) AND ${share.audienceSql(R)} ORDER BY sh.id`);
        const db = rows.map(r => Number(r.id));
        if (JSON.stringify(js) !== JSON.stringify(db)) mismatch.push({ name, js, db });
        for (const t of TARGETS) { who[t.label] = who[t.label] || []; if (js.includes(Number(t.row.id))) who[t.label].push(name); }
      }
      assert(`${GRID.length} logins × ${TARGETS.length} targets: the two rules give the same audience`, mismatch.length === 0, mismatch);
      const expect = {
        'people: Turf level 2 and field only': ['t2', 'field'],
        'division turf from sales': ['plat', 'coadmin', 'turfadmin', 'roleadmin', 't3', 't2', 't1', 'tsales'],
        'division turf from basic': ['plat', 'coadmin', 'turfadmin', 'roleadmin', 't3', 't2', 't1'],
        'division turf from full': ['plat', 'coadmin', 'turfadmin', 't3'],
        'division kiewit from sales': ['plat', 'coadmin'],
        'division payroll from sales': ['plat', 'coadmin', 'payappr'],
        'division purchase_orders from basic': ['plat', 'coadmin', 'cp'],
        'division timesheet from sales': [],
        'division executive from basic': ['plat', 'coadmin', 'p2x'],
        'company from sales': ['plat', 'coadmin', 'turfadmin', 'roleadmin', 't3', 't2', 't1', 'tsales', 'p2', 'p2x', 'payappr', 'cp'],
        'company from full': ['plat', 'coadmin', 'turfadmin', 't3', 'payappr'],
        'Paving from level 1, and Turf level 1 by name': ['plat', 'coadmin', 't1', 'p2', 'p2x'],
        'the company from level 3, and Turf sales by name': ['plat', 'coadmin', 'turfadmin', 't3', 'tsales', 'payappr'],
        'another company\'s, for its whole company': ['far'],
        'the reader\'s own (Turf level 3 shares with Turf)': ['plat', 'coadmin', 'turfadmin', 'roleadmin', 't2', 't1', 'tsales'],
      };
      const off = Object.entries(expect).filter(([k, v]) => JSON.stringify((who[k] || []).slice().sort()) !== JSON.stringify(v.slice().sort()))
        .map(([k, v]) => ({ target: k, want: v, got: who[k] }));
      assert('who is in each audience, by division and level: as the library files a document (a Kiewit "sales" and a payroll coder hold nothing; field-only only by name; another company\'s people never; the owner never)',
        off.length === 0, off);
      for (const t of TARGETS) await q('DELETE FROM mathis_threads WHERE id = $1', [t.row.thread_id]);
    });

    // ── Who may choose the company ──────────────────────────────────────
    await part('Who may share with the whole company: a company admin, exactly as the library decides one', async () => {
      const tries = [['t3', 'a level 3 who is not a company admin'], ['turfadmin', 'a Turf admin whose users.role is level 2'],
        ['roleadmin', 'a users.role admin with Turf level 2'], ['coadmin', 'a company admin']];
      for (const [name, label] of tries) {
        const tid = await mkConv(U[name]);
        const R = await authzOf(U[name]);
        let lib = true;
        try { library._plans.resolveTarget(library.libraryScope(R), { visibility: 'company', minLevel: 'sales' }); } catch { lib = false; }
        const r = await shareNow(U[name], tid, { visibility: 'company', minLevel: 'sales' });
        const ok = r.statusCode === 200;
        assert(`${label}: ${lib ? 'allowed' : 'refused (403)'}, as the library files for the company`,
          ok === lib && (ok || (r.statusCode === 403 && r.body.error === W.NO_COMPANY)) && Boolean(await shareRow(tid)) === ok, [r.statusCode, r.body, lib]);
      }
      const tid = await mkConv(U.t2);
      const r = await shareNow(U.t2, tid, { visibility: 'division', division: 'paving', minLevel: 'sales' });
      assert('a division the owner does not hold is refused (403) and nothing is written', r.statusCode === 403 && r.body.error === W.NO_DIVISION && !(await shareRow(tid)), [r.statusCode, r.body]);
      const r2 = await shareNow(U.t2, tid, { visibility: 'division', division: 'turf', minLevel: 'full' });
      assert('…and so is a level above the owner\'s own there', r2.statusCode === 403 && !(await shareRow(tid)), [r2.statusCode, r2.body]);
      const r3 = await shareNow(U.t2, tid, { visibility: 'division', division: 'turf' });
      const row = await shareRow(tid);
      assert('with no level sent: level 1, the owner\'s own there being level 1 or 2', r3.statusCode === 200 && row && row.min_level === 'basic', [r3.statusCode, r3.body]);
      const ts = await mkConv(U.tsales);
      const r4 = await shareNow(U.tsales, ts, { visibility: 'division', division: 'turf' });
      assert('…or the owner\'s own when lower (a Turf sales owner shares from sales)', r4.statusCode === 200 && (await shareRow(ts)).min_level === 'sales', [r4.statusCode, r4.body]);
      const tg = await call({ token: U.t3.token, query: { shareTargets: '1' } });
      assert('?shareTargets: the library\'s targets without "Only me", and canShareCompany as the library decides',
        tg.statusCode === 200 && tg.body.canShareCompany === false && tg.body.targets.every(t => t.visibility !== 'private')
          && tg.body.targets.some(t => t.division === 'turf' && t.maxLevel === 'full'), tg.body);
      const tgb = await call({ token: U.turfadmin.token, query: { shareTargets: '1' } });
      assert('  (a Turf admin by role is a company admin there too)', tgb.body && tgb.body.canShareCompany === true && tgb.body.targets.some(t => t.visibility === 'company'), tgb.body);
      await q('DELETE FROM mathis_thread_shares WHERE company_code = $1', [CO]);
    });

    // ── The body ──────────────────────────────────────────────────────────
    await part('A body\'s shape is a 400 before anything is read', async () => {
      const tid = await mkConv(U.owner);
      const before = LOG.length;
      for (const [label, body, msg] of [
        ['no turns', { action: 'share', id: tid, visibility: 'people' }, /turns/],
        ['no visibility', { action: 'share', id: tid, turns: 1 }, /visibility/],
        ['an unknown visibility', { action: 'share', id: tid, turns: 1, visibility: 'public' }, /visibility/],
        ['a bad level', { action: 'share', id: tid, turns: 1, visibility: 'division', division: 'turf', minLevel: 'boss' }, /minLevel/],
        ['an unknown division', { action: 'share', id: tid, turns: 1, visibility: 'division', division: 'moon' }, /division/],
        ['people that are not a list of ids', { action: 'share', id: tid, turns: 1, visibility: 'people', addPeople: ['x'] }, /People/],
        ['an update with no version', { action: 'update', id: tid, shareId: 1 }, /version/],
        ['a seen with an endId that is not a message id', { action: 'seen', id: tid, endId: 'last' }, /endId/],
      ]) {
        const r = await post(U.owner, body);
        assert(`${label}: 400`, r.statusCode === 400 && msg.test(r.body.error), [r.statusCode, r.body]);
      }
      assert('…and none of them read or wrote a thing', !LOG.slice(before).some(s => /mathis_threads|mathis_thread_shares/.test(s.text)),
        LOG.slice(before).map(s => s.text.slice(0, 50)));
    });

    // ── Sharing and reading ──────────────────────────────────────────────
    let base;
    await part('Share, then read as someone else', async () => {
      const T = [{ q: 'Sample question one', a: 'Sample answer one' }, { q: 'Sample question two', a: 'Sample answer two' }];
      base = await mkConv(U.owner, T);
      const r = await shareNow(U.owner, base, { visibility: 'people', addPeople: [U.t1.id] });
      const row = await shareRow(base);
      assert('the owner shares with a person: 200, the share row and its version 1',
        r.statusCode === 200 && r.body.ok === true && r.body.share && r.body.share.version === 1 && r.body.share.visibility === 'people'
          && JSON.stringify(r.body.share.people) === JSON.stringify([{ id: U.t1.id, name: 'sh-t1' }]) && row && row.through_turn === 2, [r.body, row]);
      const a = await audits(base, 'share');
      assert('…one audit row: ids, levels and counts, never words', a.length === 1 && a[0].detail.people === 1 && a[0].detail.throughTurn === 2
        && !JSON.stringify(a[0].detail).includes('Sample'), a);
      const o = await open(U.t1, base);
      assert('the person reads it: both pairs, oldest first, owner and title',
        o.statusCode === 200 && o.body.messages.length === 4 && o.body.messages[0].content === 'Sample question one'
          && o.body.thread.title === 'Sample question one' && o.body.thread.owner === 'sh-owner' && o.body.cut === false
          && o.body.messages.every(m => Object.keys(m).sort().join() === 'content,createdAt,role'), o.body);
      assert('…endId is the last message shown', o.body.endId === T[1].ids[1], [o.body.endId, T[1].ids]);
      const o2 = await open(U.t2, base);
      assert('someone not on it: the one 404', is404(o2), o2.body);
      const o3 = await open(U.owner, base);
      assert('the owner\'s own, as "shared with me": the one 404 (they open it as their own)', is404(o3), o3.body);
      const l = await sharedWith(U.t1);
      assert('it is in the person\'s list, New', l && l.length === 1 && l[0].id === base && l[0].isNew === true && l[0].owner === 'sh-owner'
        && l[0].title === 'Sample question one' && l[0].pinned === false
        && Object.keys(l[0]).sort().join() === 'id,isNew,owner,pinned,sharedAt,title', l);
      const lr = await listFor(U.t1);
      const idAsReader = await ownView(U.t1, base);
      assert('…never in their own threads, and GET ?id of it is still the owner call\'s "Conversation not found."',
        lr.statusCode === 200 && !lr.body.threads.some(x => x.id === base)
          && idAsReader.statusCode === 404 && idAsReader.body.error === 'Conversation not found.', [lr.body.threads, idAsReader.body]);
      const lo = await listFor(U.owner);
      const mine = (lo.body.threads || []).find(t => t.id === base);
      assert('the owner\'s own list: the row carries its share', mine && mine.share && mine.share.visibility === 'people' && mine.share.hasUnshared === false
        && mine.share.people.length === 1, mine);
      assert('…and the owner\'s "shared with me" is empty', Array.isArray(lo.body.sharedWithMe) && lo.body.sharedWithMe.length === 0 && lo.body.sharedUnseen === 0);
      const ov = await ownView(U.owner, base);
      assert('GET ?id for the owner: turns, and share with sharedThrough at the last message', ov.statusCode === 200 && ov.body.turns === 2
        && ov.body.share && ov.body.share.sharedThrough === 3 && ov.body.share.hasUnshared === false && ov.body.share.sharedBeforeWindow === false
        && ov.body.pinned === false, ov.body);
      const unshared = await mkConv(U.owner);
      const uv = await ownView(U.owner, unshared);
      assert('…an unshared one: turns and nothing else new', uv.statusCode === 200 && uv.body.turns === 1 && !('share' in uv.body) && !('pinned' in uv.body)
        && Object.keys(uv.body).sort().join() === 'messages,olderNotShown,thread,turns', Object.keys(uv.body));
      const ul = (lo.body.threads || []).find(t => t.id !== base);
      assert('…and an unshared row in the list has no share field', !ul || !('share' in ul));
    });

    await part('The mark: later questions stay private until Share the rest', async () => {
      await addTurns(base, CO, [{ q: 'Sample question three', a: 'Sample answer three' }]);
      const o = await open(U.t1, base);
      assert('a turn asked after Share is not shown', o.statusCode === 200 && o.body.messages.length === 4 && !words(o).includes('three'), o.body);
      const ov = await ownView(U.owner, base);
      assert('the owner sees hasUnshared, sharedThrough still at the old end', ov.body.share.hasUnshared === true && ov.body.share.sharedThrough === 3 && ov.body.turns === 3, ov.body.share);
      const row = await shareRow(base);
      const stale = await post(U.owner, { action: 'advance', id: base, shareId: Number(row.id), version: row.version, turns: 2 });
      assert('Share the rest with turns behind the conversation\'s (another tab asked): 409', stale.statusCode === 409 && stale.body.error === W.STALE, stale.body);
      const adv = await post(U.owner, { action: 'advance', id: base, shareId: Number(row.id), version: row.version, turns: 3 });
      assert('Share the rest: 200, version 2', adv.statusCode === 200 && adv.body.share.version === 2, adv.body);
      const o2 = await open(U.t1, base);
      assert('…and the person now reads the third pair', o2.body.messages.length === 6 && words(o2).includes('Sample answer three'));
      assert('…one advance audit row', (await audits(base, 'advance')).length === 1);
      const again = await post(U.owner, { action: 'advance', id: base, shareId: Number(row.id), version: row.version, turns: 3 });
      assert('the same Share the rest from a stale tab: 409', again.statusCode === 409 && again.body.error === W.STALE);
    });

    await part('The mark excludes a turn committed after Share with a lower id (two connections)', async () => {
      const T = [{ q: 'Sample mark one' }];
      const tid = await mkConv(U.owner, T);
      // A turn in flight on another connection: its ids taken, not committed.
      const c2 = new Client({ connectionString: URL });
      await c2.connect();
      await c2.query('BEGIN');
      const k = (await c2.query('UPDATE mathis_threads SET turns = turns + 1 WHERE id = $1 RETURNING turns', [tid])).rows[0].turns;
      const late = [];
      for (const role of ['user', 'assistant']) {
        late.push(Number((await c2.query(`INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded)
          VALUES ($1, $2, 'Sample late words', 'all', $3, TRUE) RETURNING id`, [tid, role, k])).rows[0].id));
      }
      for (const id of late) await c2.query('INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key) VALUES ($1, $2, $3, \'ver\', $4)', [id, tid, CO, VER]);
      // An untracked message lands after them and commits first (an old warm instance).
      const after = Number((await q(`INSERT INTO mathis_messages (thread_id, role, content, division) VALUES ($1, 'user', 'Sample untracked', 'all') RETURNING id`, [tid]))[0].id);
      const r = await shareIt(U.owner, tid, 1, { visibility: 'people', addPeople: [U.t1.id] });
      await c2.query('COMMIT');
      await c2.end();
      const row = await shareRow(tid);
      assert('(the share was made at 1 turn, with the untracked message\'s id as its newest)', r.statusCode === 200 && row.through_turn === 1
        && Number(row.through_message_id) === after && late.every(id => id < after), [r.body, row, late, after]);
      const o = await open(U.t1, tid);
      assert('the late turn (lower ids, a later turn) is not shared: one pair, then the untracked message stops it',
        o.statusCode === 200 && o.body.messages.length === 2 && !words(o).includes('late') && o.body.cut === true, o.body);
      const ov = await ownView(U.owner, tid);
      assert('…the owner sees it is not shared yet', ov.body.share.hasUnshared === true && ov.body.turns === 2, ov.body.share);
      const adv = await post(U.owner, { action: 'advance', id: tid, shareId: Number(row.id), version: row.version, turns: 2 });
      const o2 = await open(U.t1, tid);
      assert('Share the rest moves the mark over it', adv.statusCode === 200 && o2.body.messages.length === 4 && words(o2).includes('Sample late words'), o2.body);
      const empty = (await q('INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, \'all\') RETURNING id', [CO, U.owner.id]))[0].id;
      const e = await shareIt(U.owner, Number(empty), 0, { visibility: 'people', addPeople: [U.t1.id] });
      const er = await shareRow(Number(empty));
      assert('a conversation with no message yet shares (mark 0) without a 503', e.statusCode === 200 && er && Number(er.through_message_id) === 0 && er.through_turn === 0, e.body);
      const eo = await open(U.t1, Number(empty));
      assert('…and has nothing to show anyone yet: the one 404', is404(eo));
      const ev = await ownView(U.owner, Number(empty));
      assert('…its owner: shared, nothing shared yet (sharedThrough null, not before the window)',
        ev.body.share && ev.body.share.sharedThrough === null && ev.body.share.sharedBeforeWindow === false, ev.body.share);
    });

    // ── The cut ──────────────────────────────────────────────────────────
    await part('The cut: each reader sees pairs up to the first one their own access does not clear', async () => {
      const reader = async (tid, u) => { const r = await open(u, tid); return r.statusCode === 200 ? r.body.messages.length / 2 : 0; };
      const turf = { visibility: 'division', division: 'turf', minLevel: 'sales' };
      // An untracked pair 2.
      const t1 = await mkConv(U.owner, [{}, { tracked: false }, {}]);
      await shareNow(U.owner, t1, turf);
      assert('an untracked pair 2 stops it at pair 1, for everyone else', await reader(t1, U.t1) === 1 && await reader(t1, U.coadmin) === 1);
      // A question naming a division the reader lacks.
      const t2 = await mkConv(U.owner, [{}, { q: 'Sample question about paving', qKeys: [{ key: 'n:paving' }] }, {}]);
      await shareNow(U.owner, t2, turf);
      assert('a question naming Paving stops a Turf reader there, though its answer is clean', await reader(t2, U.t2) === 1, await reader(t2, U.t2));
      assert('…not a reader who holds Paving too', await reader(t2, U.coadmin) === 3);
      // The crew roster at the sales level.
      const roster = { key: 'f:turf:sales', detail: { parts: ['jobs.identity', 'crew.names'] } };
      const t3 = await mkConv(U.owner, [{}, { aKeys: [roster] }]);
      await shareNow(U.owner, t3, turf);
      assert('a crew roster read at the sales level stops a Turf sales reader', await reader(t3, U.tsales) === 1);
      assert('…and shows for Turf level 1 (the share floor)', await reader(t3, U.t1) === 2);
      // A private library file, then filed to Turf.
      const [doc] = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, visibility, title, filename, size_bytes, part_count, status)
        VALUES ($1, $2, 'private', 'Sample notes', 'sample.txt', 10, 1, 'ready') RETURNING id`, [CO, U.owner.id]);
      const t4 = await mkConv(U.owner, [{}, { qKeys: [{ ref: 'a', key: `doc:${doc.id}` }], aKeys: [{ key: `doc:${doc.id}` }] }]);
      await shareNow(U.owner, t4, turf);
      assert('an answer that quoted the owner\'s private file (an attachment) stops there, even for a company admin', await reader(t4, U.t1) === 1 && await reader(t4, U.coadmin) === 1);
      await q("UPDATE mathis_library_docs SET visibility = 'division', division = 'turf', min_level = 'basic' WHERE id = $1", [doc.id]);
      assert('…filed to Turf from level 1, it shows for Turf level 1', await reader(t4, U.t1) === 2);
      assert('…and still not for Turf sales', await reader(t4, U.tsales) === 1);
      await q("UPDATE mathis_library_docs SET min_level = 'full' WHERE id = $1", [doc.id]);
      assert('…re-filed narrower (Turf level 3): Turf level 1 stops there again, Turf level 3 reads both',
        await reader(t4, U.t1) === 1 && await reader(t4, U.t3) === 2);
      await q('DELETE FROM mathis_library_docs WHERE id = $1', [doc.id]);
      const own4 = await ownView(U.owner, t4);
      assert('…deleted: it stops there for everyone else, a company admin too, and the owner still reads their own answer',
        await reader(t4, U.t3) === 1 && await reader(t4, U.coadmin) === 1
          && own4.statusCode === 200 && own4.body.messages.length === 4 && !JSON.stringify(own4.body).includes(share.WITHHELD_TEXT), own4.body);
      // A job file, then in the trash.
      await q(`INSERT INTO project_documents (id, company_code, division, filename, storage_key) VALUES ('sample-file-1', $1, 'turf', 'sample.pdf', 'k/sample') ON CONFLICT (id) DO NOTHING`, [CO]);
      const t5 = await mkConv(U.owner, [{}, { aKeys: [{ key: 'v:turf:sample-file-1' }] }]);
      await shareNow(U.owner, t5, turf);
      assert('a job file still there shows for a Turf reader', await reader(t5, U.t1) === 2);
      assert('…not for a reader who does not hold Turf (by name)', await (async () => {
        await post(U.owner, Object.assign({ action: 'update', id: t5 }, await (async () => { const s = await shareRow(t5); return { shareId: Number(s.id), version: s.version, addPeople: [U.p2.id] }; })()));
        return await reader(t5, U.p2) === 1;
      })());
      await q("UPDATE project_documents SET deleted_at = NOW() WHERE id = 'sample-file-1'");
      assert('in the trash: it stops there, for a company admin too', await reader(t5, U.t1) === 1 && await reader(t5, U.coadmin) === 1);
      // An Executive roll-up, an action.
      const t6 = await mkConv(U.owner, [{}, { aKeys: [{ key: `only:${U.owner.id}` }, { key: 'x:turf:full', detail: { parts: ['jobs.identity'] } }] }]);
      await shareNow(U.owner, t6, turf);
      assert('an Executive roll-up (only:<owner>) is never shown', await reader(t6, U.coadmin) === 1);
      const t7 = await mkConv(U.owner, [{}, { a: 'Sample action card words', aKeys: [{ key: `only:${U.owner.id}` }, { key: 'card:daily_tracking:turf:full', ref: 'act' }] }, {}]);
      await shareNow(U.owner, t7, turf);
      const o7 = await open(U.coadmin, t7);
      assert('an action turn is never shown, nor anything after it', o7.body.messages.length === 2 && !words(o7).includes('action card'), o7.body);
      // Questions only with their answer.
      const t8 = await mkConv(U.owner, [{}]);
      await q("INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded) VALUES ($1, 'user', 'Sample lone question', 'all', 2, TRUE)", [t8]);
      await q('UPDATE mathis_threads SET turns = 2 WHERE id = $1', [t8]);
      await shareNow(U.owner, t8, turf);
      const o8 = await open(U.t1, t8);
      assert('a question with no answer is not shown', o8.body.messages.length === 2 && !words(o8).includes('lone'), o8.body);
      // Nothing visible: no title anywhere.
      const T9 = [{ q: 'Sample secret title', aKeys: [{ key: `only:${U.owner.id}` }] }, {}];
      const t9 = await mkConv(U.owner, T9);
      await shareNow(U.owner, t9, turf);
      const before = LOG.length;
      const l9 = await sharedWith(U.t1);
      const titleSt = LOG.slice(before).filter(s => /first_question/.test(s.text) && /mathis_thread_shares/.test(s.text));
      assert('a share whose first pair is withheld is not listed, and its title never read',
        !l9.some(x => x.id === t9) && !JSON.stringify(l9).includes('secret title')
          && !LOG.slice(before).some(s => /m\.content/.test(s.text) && JSON.stringify(s.params).includes(String(t9))), l9);
      const row9 = await shareRow(t9);
      const arrayAt = (s, re) => { const m = s.text.match(re); return m ? String(s.params[Number(m[1]) - 1]).replace(/[{}"]/g, '').split(',').filter(Boolean).map(Number) : null; };
      assert('…the title statement was not handed its share or its first question',
        titleSt.length >= 1 && titleSt.every(s => {
          const shares = arrayAt(s, /sh\.id = ANY\(\$(\d+)/), msgs = arrayAt(s, /m\.id = ANY\(\$(\d+)/);
          return shares && msgs && !shares.includes(Number(row9.id)) && !msgs.includes(T9[0].ids[0]);
        }), titleSt.map(s => s.params));
      const o9 = await open(U.t1, t9);
      assert('…and opening it is the one 404', is404(o9));
    });

    // ── A refusal of the intercompany list ───────────────────────────────
    // Its sentence names the asker's level in each division the list is
    // reached through ("this login holds level 1 in Dust Control"): a reader
    // who does not hold one of them is stopped at that pair, as at any other
    // pair that names a division they lack. The keys are the real engine's,
    // as the question endpoint records them.
    await part('An intercompany list refusal stops a reader who lacks a division whose level it names', async () => {
      const data = require(root('api/lib/mathis-data'));
      const reader = async (tid, u) => { const r = await open(u, tid); return r.statusCode === 200 ? r.body.messages.length / 2 : 0; };
      const O = await mkUser(CO, 'sh-icref-owner', { dust: 'level1' }, 'level1');
      const out = await quiet(async () => data.runQuery({ sql: nsql, companyCode: CO, authz: await authzOf(O), division: null },
        { dataset: 'intercompany_billing', columns: ['date', 'customer_total'] }));
      assert('(a Dust Control level 1 with no Intercompany or Trucking role is refused the customer charge, by a sentence naming its level)',
        /this login holds level 1 in Dust Control\./.test(String(out && out.error)) && Array.isArray(out.used), out && String(out.error).slice(0, 200));
      const aKeys = (out.used || []).map(k => ({ key: k.key, detail: k.detail || null }));
      const tid = await mkConv(O, [{}, { a: 'Sample refusal words', aKeys }, {}]);
      const noDust = await mkUser(CO, 'sh-icref-nodust', { intercompany: 'level3', trucking: 'level3' }, 'level3');
      const noTruck = await mkUser(CO, 'sh-icref-notruck', { intercompany: 'level3', dust: 'level3' }, 'level3');
      const all3 = await mkUser(CO, 'sh-icref-all', { intercompany: 'level3', trucking: 'level1', dust: 'level1' }, 'level1');
      const r = await shareNow(O, tid, { visibility: 'people', addPeople: [noDust.id, noTruck.id, all3.id] });
      assert('(shared by name with three readers)', r.statusCode === 200, r.body);
      const o = await open(noDust, tid);
      assert('a reader in Intercompany and Trucking but not Dust Control is stopped at that pair, and never given its words',
        await reader(tid, noDust) === 1 && !words(o).includes('Sample refusal words'), [await reader(tid, noDust), aKeys.map(k => k.key)]);
      assert('…so is one in Intercompany and Dust Control but not Trucking, which the sentence says the asker did not hold',
        await reader(tid, noTruck) === 1, [await reader(tid, noTruck), aKeys.map(k => k.key)]);
      assert('…while one who holds all three reads past it', await reader(tid, all3) === 3, [await reader(tid, all3), aKeys.map(k => k.key)]);
      await q('DELETE FROM mathis_threads WHERE id = $1', [tid]);
    });

    // The IC amount refused by its payIn: the sentence says the asker's
    // level in Intercompany ("IC amount needs level 3 or admin in
    // Intercompany; this login holds level 2 there"), and Mathis may pass it
    // on as "IC", which names no division for the scan. The refusal's own
    // keys stop a Trucking level 3 reader without Intercompany at that pair;
    // a reader who holds Intercompany reads past it. The keys are the real
    // engine's plus the scan of the answer, as the question endpoint
    // records them.
    await part('A refusal of the IC amount stops a reader who does not hold Intercompany, whatever the answer calls it', async () => {
      const data = require(root('api/lib/mathis-data'));
      const reader = async (tid, u) => { const r = await open(u, tid); return r.statusCode === 200 ? r.body.messages.length / 2 : 0; };
      const O = await mkUser(CO, 'sh-icamt-owner', { intercompany: 'level2', trucking: 'level3' }, 'level3');
      const OA = await authzOf(O);
      const out = await quiet(async () => data.runQuery({ sql: nsql, companyCode: CO, authz: OA, division: null },
        { dataset: 'intercompany_billing', columns: ['date', 'ic_amount'] }));
      assert('(an Intercompany level 2 with Trucking level 3 is refused the IC amount, by a sentence naming its Intercompany level)',
        /IC amount needs level 3 or admin in Intercompany; this login holds level 2 there/.test(String(out && out.error)) && Array.isArray(out.used),
        out && String(out.error).slice(0, 200));
      const answer = 'IC amounts need level 3 or admin, and your login holds level 2 there. An administrator can change it.';
      const aKeys = (out.used || []).concat(share.scanDivisions(share.ownWords(answer, []), OA))
        .map(k => ({ key: k.key, detail: k.detail || null }));
      const tid = await mkConv(O, [{}, { a: answer, aKeys }, {}]);
      const truck = await mkUser(CO, 'sh-icamt-truck', { trucking: 'level3' }, 'level3');
      const withIc = await mkUser(CO, 'sh-icamt-ic', { intercompany: 'level1', trucking: 'level3' }, 'level3');
      const r = await shareNow(O, tid, { visibility: 'people', addPeople: [truck.id, withIc.id] });
      assert('(shared by name with two readers)', r.statusCode === 200, r.body);
      const o = await open(truck, tid);
      assert('a Trucking level 3 reader without Intercompany is stopped at that pair, and never given its words',
        await reader(tid, truck) === 1 && !words(o).includes('holds level 2 there'), [await reader(tid, truck), aKeys.map(k => k.key).filter(k => !k.startsWith('fld:'))]);
      assert('…while one who holds Intercompany (level 1, with Trucking level 3) reads past it',
        await reader(tid, withIc) === 3, [await reader(tid, withIc), aKeys.map(k => k.key).filter(k => !k.startsWith('fld:'))]);
      await q('DELETE FROM mathis_threads WHERE id = $1', [tid]);
    });

    // ── PM-F5: another company is refused before anything is weighed ─────
    // meets never asks which company a conversation is in. A conversation
    // of SHRA shared with the whole company from sales, every key of which
    // SHRB's admin meets, and a people row naming them that the endpoint
    // could never write: every path refuses them, and with the audience
    // rule's company comparisons taken out (a copy of mathis-share.js) the
    // cut still refuses them before a single key is weighed.
    await part('PM-F5: a reader of another company is refused on every path, before any key is weighed', async () => {
      const tid = await mkConv(U.host, [{}, {}]);
      const [{ max }] = await q('SELECT MAX(id)::bigint AS max FROM mathis_messages WHERE thread_id = $1', [tid]);
      const [row] = await q(`INSERT INTO mathis_thread_shares (thread_id, company_code, owner_id, visibility, division, min_level, through_turn, through_message_id)
        VALUES ($1, $2, $3, 'company', NULL, 'sales', 2, $4) RETURNING id`, [tid, CO, U.host.id, max]);
      await q('INSERT INTO mathis_thread_people (share_id, thread_id, user_id, company_code) VALUES ($1, $2, $3, $4)', [row.id, tid, U.far.id, CO]);
      const Rfar = await authzOf(U.far);
      assert('(SHRB\'s admin meets every key of it: meets has no company check)', share.meets('n:turf', Rfar, { owner: false, live: null }));
      const seenOn = await open(U.t1, tid);
      assert('(the same company\'s Turf level 1 opens it: both pairs)', seenOn.statusCode === 200 && seenOn.body.messages.length === 4, [seenOn.statusCode]);
      const o = await open(U.far, tid);
      const l = await sharedWith(U.far), c = await countFor(U.far);
      const seen = await post(U.far, { action: 'seen', id: tid, endId: Number(max) });
      const hide = await post(U.far, { action: 'hide', id: tid });
      const pin = await post(U.far, { action: 'pin', id: tid });
      EXPECT.company = null;
      assert('opening it, seen, Remove from my list and pin: the one 404 each, and no mark written',
        is404(o) && is404(seen) && is404(hide) && is404(pin) && !(await markOf(U.far, tid)), [o.body, seen.body, hide.body, pin.body]);
      assert('…not in their Shared with me, not in their count', Array.isArray(l) && !l.some(x => x.id === tid) && c && c.conversations === 0, [l, c]);
      // A follow-up's seed and its thr: check (sharing PR 6), where built.
      if (typeof share.seedFor === 'function') {
        const seed = await share.seedFor(nsql, Rfar, tid);
        const thr = await share.threadsOpen(nsql, Rfar, [tid]);
        assert('…no follow-up seed, and the thr: check does not open it', seed === null && thr.size === 0, [seed, [...thr]]);
      }

      // The audience rule's company comparisons taken out: only the cut's own check is left.
      let src = fs.readFileSync(root('api/lib/mathis-share.js'), 'utf8');
      const edits = [
        ['return F`(sh.company_code = ${a.companyCode} AND sh.owner_id <> ${a.userId} AND (', 'return F`(sh.owner_id <> ${a.userId} AND ('],
        ['WHERE ap.share_id = sh.id AND ap.user_id = ${a.userId} AND ap.company_code = ${a.companyCode})', 'WHERE ap.share_id = sh.id AND ap.user_id = ${a.userId})'],
        ['if (String(sh.company_code) !== a.companyCode || Number(sh.owner_id) === a.userId) return false;', 'if (Number(sh.owner_id) === a.userId) return false;'],
      ];
      const missing = edits.filter(([from]) => src.split(from).length !== 2).map(([from]) => from.slice(0, 60));
      assert('(the audience rule\'s three company comparisons are found once each)', missing.length === 0, missing);
      for (const [from, to] of edits) src = src.replace(from, to);
      const SHARE_PATH = root('api/lib/mathis-share.js');
      const mod = new Module(SHARE_PATH, module);
      mod.filename = SHARE_PATH;
      mod.paths = Module._nodeModulePaths(path.dirname(SHARE_PATH));
      mod._compile(src, SHARE_PATH);
      const M = mod.exports;
      const [e] = await M.readShared(nsql, Rfar, { ids: [tid], through: 'all' });
      assert('(without them, the share and its four messages do reach SHRB\'s admin)', Boolean(e) && e.messages.length === 4, e && e.messages.length);
      const list = await M.sharedList(nsql, Rfar);
      assert('…and still they are shown no pair: the cut refuses another company before meets',
        e && e.cut.pairs === 0 && e.cut.visibleIds.length === 0 && await M.readSharedThread(nsql, Rfar, tid) === null
          && !(await M.openableShared(nsql, Rfar, tid)) && await M.markSeen(nsql, Rfar, tid, Number(max)) === null
          && !list.list.some(x => x.id === tid) && await M.sharedCount(nsql, Rfar) === 0
          && (typeof M.seedFor !== 'function' || await M.seedFor(nsql, Rfar, tid) === null),
        e && e.cut);
      assert('…and no mark was written for them', !(await markOf(U.far, tid)));
      await q('DELETE FROM mathis_threads WHERE id = $1', [tid]);
    });

    // ── Two phases ───────────────────────────────────────────────────────
    await part('Two phases: keys first, words only of what was cleared', async () => {
      const O = await newOwner();
      const tid = await mkConv(O, [{}, { a: 'Sample withheld canary', aKeys: [{ key: 'n:paving' }] }, {}]);
      await shareNow(O, tid, { visibility: 'people', addPeople: [U.t1.id, U.coadmin.id] });
      const paths = [];
      const track = async (label, fn) => { const from = LOG.length; await fn(); paths.push({ label, st: LOG.slice(from) }); };
      await track('GET ?shared=N', () => open(U.t1, tid));
      await track('the list', () => listFor(U.t1));
      await track('the count', () => countFor(U.t1));
      await track('pin', () => post(U.t1, { action: 'pin', id: tid }));
      await track('unpin', () => post(U.t1, { action: 'unpin', id: tid }));
      await track('seen', () => post(U.t1, { action: 'seen', id: tid, endId: 999999999 }));
      await track('hide', () => post(U.coadmin, { action: 'hide', id: tid }));
      const bad = [];
      for (const p of paths) {
        for (const s of p.st) {
          const t = s.text;
          if (/mathis_turn_sources/.test(t)) {
            if (/\bcontent\b|access_mark/.test(t)) bad.push(`${p.label}: keys statement reads content or the access mark`);
            const details = t.match(/detail[^,\s]*/g) || [];
            if (details.some(d => !/^detail->'(fields|parts)'$/.test(d))) bad.push(`${p.label}: keys statement reads detail whole: ${details}`);
          }
          const sharedWords = /m\.content/.test(t) && /mathis_thread_shares/.test(t);
          if (sharedWords && !/mathis_thread_people ap/.test(t)) bad.push(`${p.label}: a words statement without the audience`);
          if (sharedWords && !/sh\.through_turn/.test(t)) bad.push(`${p.label}: a words statement without the range`);
        }
      }
      assert('no keys statement reads content, the access mark or detail whole; every words statement repeats the audience and the range',
        bad.length === 0 && paths.every(p => p.st.length > 0), bad);
      assert('the withheld words never left the database on any of these paths', !paths.some(p => JSON.stringify(p).includes('withheld canary')));
      const kOnly = paths.find(p => p.label === 'the count');
      assert('the count reads keys only (no words statement at all)', kOnly.st.length > 0 && kOnly.st.every(s => !/\bcontent\b/.test(s.text)), kOnly.st.map(s => s.text.slice(0, 60)));

      // Phase 1 has no 200 cap: 130 clean pairs are all cleared.
      const big = await mkConv(O, []);
      await q(`WITH m AS (
          INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded)
          SELECT $1, r.role, 'Sample bulk ' || r.role || ' ' || g, 'all', g, TRUE
          FROM generate_series(1, 130) g, (VALUES ('user', 0), ('assistant', 1)) r(role, o) ORDER BY g, r.o
          RETURNING id)
        INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key) SELECT id, $1, $2, 'ver', $3 FROM m`, [big, CO, VER]);
      await q('UPDATE mathis_threads SET turns = 130 WHERE id = $1', [big]);
      await shareNow(O, big, { visibility: 'people', addPeople: [U.t1.id] });
      const ob = await open(U.t1, big);
      assert('a 260-message conversation: all 130 pairs are cleared and shown', ob.statusCode === 200 && ob.body.messages.length === 260 && ob.body.cut === false && !ob.body.truncated, [ob.statusCode, ob.body.messages && ob.body.messages.length]);
      await q(`WITH m AS (
          INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded)
          SELECT $1, r.role, 'Sample bulk ' || r.role || ' ' || g, 'all', g, TRUE
          FROM generate_series(131, 205) g, (VALUES ('user', 0), ('assistant', 1)) r(role, o) ORDER BY g, r.o
          RETURNING id)
        INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key) SELECT id, $1, $2, 'ver', $3 FROM m`, [big, CO, VER]);
      await q('UPDATE mathis_threads SET turns = 205 WHERE id = $1', [big]);
      const brow = await shareRow(big);
      await post(O, { action: 'advance', id: big, shareId: Number(brow.id), version: brow.version, turns: 205 });
      const ot = await open(U.t1, big);
      assert('205 pairs: the first 200 are shown, with truncated', ot.body.messages.length === 400 && ot.body.truncated === true
        && ot.body.endId === Number((await q("SELECT id FROM mathis_messages WHERE thread_id = $1 AND turn_no = 200 AND role = 'assistant'", [big]))[0].id), [ot.body.messages.length, ot.body.truncated]);
      assert('…and the sentence for it is the plan\'s', share.SHARE_WORDS.TRUNCATED === 'Only the first 200 questions and answers are shown here.');

      await post(U.t1, { action: 'seen', id: big, endId: ot.body.endId });
      assert('…seen through the 200th pair, it is no longer New', (await sharedWith(U.t1)).find(x => x.id === big).isNew === false);

      // The list reads a share's whole range only when it may be New.
      const R = await authzOf(U.t1);
      const small = await mkConv(O, [{}, {}, {}]);
      await shareNow(O, small, { visibility: 'people', addPeople: [U.t1.id] });
      const listed = async () => (await share.readShared(nsql, R, { list: true, pins: true, through: 'first' })).find(e => e.share.threadId === small);
      const first = await listed();
      assert('never seen: the list reads its first pair only (New from that alone)', first && first.messages.length === 2 && share._share.newOf(first), first && first.messages.length);
      const os = await open(U.t1, small);
      await post(U.t1, { action: 'seen', id: small, endId: os.body.endId });
      const later = await listed();
      assert('seen through its end: only its first pair', later && later.messages.length === 2, later && later.messages.length);

      // The audience is repeated in the words' statement: taken off between
      // the phases, nothing comes back — and without the repeat, it would.
      const between = (sqlIn, hook) => {
        const f = (strings, ...values) => {
          const text = strings.join('$');
          const p = sqlIn(strings, ...values);
          return /mathis_turn_sources/.test(text) ? p.then(async rows => { await hook(); return rows; }) : p;
        };
        f.transaction = sqlIn.transaction;
        return f;
      };
      const mid = await mkConv(O, [{ a: 'Sample between canary' }]);
      await shareNow(O, mid, { visibility: 'people', addPeople: [U.t2.id] });
      const R2 = await authzOf(U.t2);
      const takeOff = () => q('DELETE FROM mathis_thread_people WHERE thread_id = $1 AND user_id = $2', [mid, U.t2.id]);
      const got = await share.readSharedThread(between(nsql, takeOff), R2, mid);
      assert('a person taken off between the two reads gets nothing', got === null, got);
      const SHARE_PATH = root('api/lib/mathis-share.js');
      let src = fs.readFileSync(SHARE_PATH, 'utf8');
      const cut = '      AND ${again}\n    ORDER BY m.id`);';
      const okMut = src.split(cut).length === 2;
      let leaked = null;
      if (okMut) {
        src = src.replace(cut, '    ORDER BY m.id`);');
        const m = new Module(SHARE_PATH, module);
        m.filename = SHARE_PATH;
        m.paths = Module._nodeModulePaths(path.dirname(SHARE_PATH));
        m._compile(src, SHARE_PATH);
        const mid2 = await mkConv(O, [{ a: 'Sample mutant canary' }]);
        await shareNow(O, mid2, { visibility: 'people', addPeople: [U.t2.id] });
        const takeOff2 = () => q('DELETE FROM mathis_thread_people WHERE thread_id = $1 AND user_id = $2', [mid2, U.t2.id]);
        // (The mutant's words statement binds no company: not this file's to scope-check.)
        const was = EXPECT.company;
        EXPECT.company = null;
        try { leaked = await m.exports.readSharedThread(between(nsql, takeOff2), R2, mid2); } finally { EXPECT.company = was; }
      }
      assert('mutation: without the audience repeated in the words\' statement, the canary comes back (so the check above is a real one)',
        okMut && leaked && JSON.stringify(leaked).includes('mutant canary'), okMut ? leaked : 'the line to take out was not found once');
    });

    // ── Combined audiences, removals, and the next request ───────────────
    await part('A person named beside a division; changes take effect on the next request', async () => {
      const O = await newOwner();
      const tid = await mkConv(O, [{}, {}]);
      const p2Before = (await countFor(U.p2)).conversations, t2Before = (await countFor(U.t2)).conversations;
      const r = await shareNow(O, tid, { visibility: 'division', division: 'turf', minLevel: 'basic', addPeople: [U.p2.id] });
      assert('shared with Turf from level 1 and with a Paving person by name', r.statusCode === 200 && (await peopleOn(tid)).join() === String(U.p2.id), r.body);
      const op = await open(U.p2, tid);
      assert('the named person outside Turf reads it (pairs that need nothing of Turf)', op.statusCode === 200 && op.body.messages.length === 4);
      assert('…and it counts toward their badge (named)', (await countFor(U.p2)).conversations === p2Before + 1);
      assert('a Turf level 2 reader finds it through the division, New, and it does not count (not named)',
        (await sharedWith(U.t2)).some(x => x.id === tid && x.isNew) && (await countFor(U.t2)).conversations === t2Before);
      const s = await shareRow(tid);
      const rm = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, removePeople: [U.p2.id] });
      assert('removing the person: 200, version 2', rm.statusCode === 200 && rm.body.share.version === 2 && rm.body.share.people.length === 0, rm.body);
      assert('…their next request with the same token: the one 404, and the count drops', is404(await open(U.p2, tid)) && (await countFor(U.p2)).conversations === p2Before);
      assert('…the division audience is as it was', (await open(U.t2, tid)).statusCode === 200);
      const s2 = await shareRow(tid);
      const raise = await post(O, { action: 'update', id: tid, shareId: Number(s2.id), version: s2.version, minLevel: 'full' });
      assert('raising the level (narrowing): 200; Turf level 2 is out on the next request, Turf level 3 still in',
        raise.statusCode === 200 && is404(await open(U.t2, tid)) && (await open(U.t3, tid)).statusCode === 200, raise.body);
      const s3 = await shareRow(tid);
      await post(O, { action: 'update', id: tid, shareId: Number(s3.id), version: s3.version, minLevel: 'basic' });
      await q("UPDATE users SET division_roles = '{\"turf\": \"sales\"}' WHERE id = $1", [U.t2.id]);
      assert('a reader whose own level is lowered (Turf 2 to sales): the one 404 on their next request', is404(await open(U.t2, tid)));
      await q("UPDATE users SET division_roles = '{\"turf\": \"level2\"}' WHERE id = $1", [U.t2.id]);
      assert('…and back when it is restored', (await open(U.t2, tid)).statusCode === 200);
      const un = await post(O, { action: 'unshare', id: tid });
      assert('unshare: 200; the next request is the one 404', un.statusCode === 200 && un.body.shared === false && is404(await open(U.t2, tid)) && !(await shareRow(tid)), un.body);
      assert('…one unshare audit row', (await audits(tid, 'unshare')).length === 1);
      const un2 = await post(O, { action: 'unshare', id: tid });
      assert('unshare retried on the owner\'s own unshared conversation: 200 (a lost reply retried)', un2.statusCode === 200, un2.body);
      assert('…and it writes no second audit row', (await audits(tid, 'unshare')).length === 1);

      const gone1 = await mkUser(CO, 'sh-gone-reader', { turf: 'level2' }, 'level2');
      const tg = await mkConv(O, [{}]);
      await shareNow(O, tg, { visibility: 'people', addPeople: [gone1.id] });
      assert('(the reader opens it)', (await open(gone1, tg)).statusCode === 200);
      await q('DELETE FROM users WHERE id = $1', [gone1.id]);
      const after = await open(gone1, tg);
      assert('a deleted reader\'s token is signed out (401) and their name is off the share', after.statusCode === 401 && (await peopleOn(tg)).length === 0, after.statusCode);
      const gone2 = await mkUser(CO, 'sh-gone-owner', { turf: 'level3' }, 'level3');
      const to = await mkConv(gone2, [{}]);
      await shareNow(gone2, to, { visibility: 'people', addPeople: [U.t1.id] });
      assert('(the reader opens a conversation of an owner about to be deleted)', (await open(U.t1, to)).statusCode === 200);
      await q('DELETE FROM users WHERE id = $1', [gone2.id]);
      assert('the owner deleted: the one 404 on the reader\'s next request', is404(await open(U.t1, to)));

      const tf = await mkConv(O, [{}]);
      await shareNow(O, tf, { visibility: 'people', addPeople: [U.t1.id] });
      const del = await call({ method: 'DELETE', token: O.token, query: { id: String(tf) } });
      const fa = await audits(tf, 'forgotten');
      assert('forgetting a shared conversation: 200 as before, one forgotten audit row (ids and counts)', del.statusCode === 200 && del.body.ok === true
        && fa.length === 1 && fa[0].detail.people === 1 && fa[0].actor_id === O.id, [del.body, fa]);
      assert('…the reader\'s next request: the one 404', is404(await open(U.t1, tf)));
      const tu = await mkConv(O, [{}]);
      await call({ method: 'DELETE', token: O.token, query: { id: String(tu) } });
      assert('forgetting an unshared one writes no audit row', (await audits(tu)).length === 0);

      // A Share of the same owner in flight on another connection (their
      // sharing lock held, its row not written yet) when they forget it.
      const tr = await mkConv(O, [{}]);
      const [{ m: lastId }] = await q('SELECT MAX(id) AS m FROM mathis_messages WHERE thread_id = $1', [tr]);
      const c3 = new Client({ connectionString: URL });
      await c3.connect();
      let early = null, wrote = null, del2 = null;
      try {
        await c3.query('BEGIN');
        await c3.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`mathis-shares:${CO}:${O.id}`]);
        let settled = false;
        const pending = call({ method: 'DELETE', token: O.token, query: { id: String(tr) } }).then(r => { settled = true; return r; });
        await new Promise(r => setTimeout(r, 600));
        early = settled;
        try {
          wrote = (await c3.query(`INSERT INTO mathis_thread_shares (thread_id, company_code, owner_id, visibility, through_turn, through_message_id)
                                   VALUES ($1, $2, $3, 'people', 1, $4) RETURNING id`, [tr, CO, O.id, lastId])).rows[0];
          await c3.query('COMMIT');
        } catch (e) { wrote = { error: e.code || e.message }; await c3.query('ROLLBACK').catch(() => {}); }
        del2 = await pending;
      } finally { await c3.end().catch(() => {}); }
      assert('forgetting while a Share of the same owner is in flight: forget waits for it', early === false, { early });
      assert('…the Share writes (its conversation is still there, no foreign-key failure)', !!(wrote && wrote.id), wrote);
      const fr = await audits(tr, 'forgotten');
      assert('…then forget answers 200, audits the share it ended (one forgotten row naming it), and nothing of it is left',
        del2 && del2.statusCode === 200 && fr.length === 1 && wrote && Number(fr[0].detail.shareId) === Number(wrote.id) && !(await shareRow(tr)), [del2 && del2.body, fr]);
    });

    // ── People ────────────────────────────────────────────────────────────
    await part('People: in the owner\'s company, never the owner', async () => {
      const O = await newOwner();
      const tid = await mkConv(O, [{}]);
      for (const [label, id] of [['another company\'s person', U.far.id], ['the owner themselves', O.id], ['nobody at all', 2000000000]]) {
        const r = await shareNow(O, tid, { visibility: 'people', addPeople: [U.t1.id, id] });
        assert(`${label}: 400 "No such person in your company.", nothing written`, r.statusCode === 400 && r.body.error === W.NO_PERSON && !(await shareRow(tid)), r.body);
      }
      const ok = await shareNow(O, tid, { visibility: 'people', addPeople: [U.t1.id] });
      const s = await shareRow(tid);
      const bad = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [U.far.id] });
      assert('…in an update too, and the version is not spent', ok.statusCode === 200 && bad.statusCode === 400 && bad.body.error === W.NO_PERSON
        && (await shareRow(tid)).version === s.version, bad.body);
      const field = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [U.field.id] });
      assert('a field-only person may be named', field.statusCode === 200 && (await open(U.field, tid)).statusCode === 200, field.body);

      // Search
      const search = (u, qs) => call({ token: u.token, query: { people: '1', q: qs } });
      const r1 = await search(O, 'SH-T');
      const names = (r1.body && r1.body.people || []).map(p => p.name);
      assert('a search matches the start of a username, any case, in the caller\'s company, at most 8',
        r1.statusCode === 200 && names.length >= 4 && names.length <= 8 && names.every(n => n.startsWith('sh-t')) && !names.includes('sh-owner'), r1.body);
      const r2 = await search(O, 'sh-');
      assert('…never more than 8, never the caller, never another company', r2.body.people.length === 8 && !r2.body.people.some(p => p.id === O.id || p.id === U.far.id));
      const r3 = await search(O, 'sh_%');
      assert('…% and _ are themselves, not wildcards', r3.statusCode === 200 && r3.body.people.length === 0, r3.body);
      const used = async u => ((await q('SELECT people_lookups FROM mathis_usage WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, u.id]))[0] || {}).people_lookups;
      const n0 = await used(O);
      const short = await search(O, 'sh');
      assert('two characters: 400, and not counted', short.statusCode === 400 && (await used(O)) === n0, [short.body, n0]);
      await q('UPDATE mathis_usage SET people_lookups = 199 WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, O.id]);
      const r200 = await search(O, 'sh-t');
      const r201 = await search(O, 'sh-t');
      assert('the 200th search of the day answers; the 201st is 429 in the plan\'s words', r200.statusCode === 200 && r201.statusCode === 429 && r201.body.error === W.LOOKUPS, [r200.statusCode, r201.body]);
      assert('…and the count is the person\'s own (another person still searches)', (await search(U.t1, 'sh-t')).statusCode === 200);
    });

    // ── Two tabs ─────────────────────────────────────────────────────────
    await part('Two tabs: a stale change is refused, never applied', async () => {
      const O = await newOwner();
      const tid = await mkConv(O, [{}]);
      const a = await shareNow(O, tid, { visibility: 'people', addPeople: [U.t1.id] });
      const b = await shareNow(O, tid, { visibility: 'people', addPeople: [U.t2.id] });
      assert('a second share from another tab: 409, the first stands', a.statusCode === 200 && b.statusCode === 409 && b.body.error === W.STALE
        && (await peopleOn(tid)).join() === String(U.t1.id), b.body);
      const s = await shareRow(tid);
      await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, removePeople: [U.t1.id] });
      const stale = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [U.t3.id] });
      assert('addPeople from a tab that missed a removal: 409, nothing added', stale.statusCode === 409 && stale.body.error === W.STALE && (await peopleOn(tid)).length === 0, stale.body);
      await post(O, { action: 'unshare', id: tid });
      const afterUn = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version + 1, addPeople: [U.t3.id] });
      const advUn = await post(O, { action: 'advance', id: tid, shareId: Number(s.id), version: s.version + 1, turns: 1 });
      assert('an update or Share the rest after another tab stopped sharing: 409, nothing shared', afterUn.statusCode === 409 && advUn.statusCode === 409 && !(await shareRow(tid)), [afterUn.body, advUn.body]);
      await addTurns(tid, CO, [{}]);
      const behind = await shareIt(O, tid, 1, { visibility: 'people', addPeople: [U.t1.id] });
      assert('a share sent with turns behind the conversation (another tab asked a turn): 409', behind.statusCode === 409 && behind.body.error === W.STALE && !(await shareRow(tid)), behind.body);

      // Not the owner: the one 404, never a 409 or a 403.
      const ok = await shareNow(O, tid, { visibility: 'division', division: 'turf', minLevel: 'basic' });
      const s2 = await shareRow(tid);
      const tries = [
        { action: 'share', id: tid, turns: 2, visibility: 'company' },
        { action: 'update', id: tid, shareId: Number(s2.id), version: 99, addPeople: [U.t1.id] },
        { action: 'update', id: tid, shareId: Number(s2.id), version: s2.version, visibility: 'company' },
        { action: 'advance', id: tid, shareId: Number(s2.id), version: 99, turns: 9 },
        { action: 'unshare', id: tid },
      ];
      const res = [];
      for (const body of tries) { const r = await post(U.t2, body); res.push(r); if (r.statusCode === 404) NOT_FOUND.add(JSON.stringify(r.body)); }
      assert('a reader of it posting share, update (stale or not), advance or unshare: the one 404 each, and nothing changes',
        ok.statusCode === 200 && res.every(is404) && (await shareRow(tid)).version === s2.version, res.map(r => [r.statusCode, r.body]));
      const strangerThread = await mkConv(U.t2, [{}]);
      const sOwn = await shareIt(U.t3, strangerThread, 1, { visibility: 'people', addPeople: [U.t1.id] });
      assert('sharing someone else\'s conversation (by its id): the one 404', is404(sOwn));
    });

    // ── Widening is re-checked against the owner now ────────────────────
    await part('A widening change is re-checked against what the owner holds now', async () => {
      const ex = await mkUser(CO, 'sh-exadmin', EVERY, 'admin');
      const tid = await mkConv(ex, [{}]);
      const r = await shareNow(ex, tid, { visibility: 'company', minLevel: 'basic', addPeople: [U.field.id] });
      assert('(a company admin shares with the company)', r.statusCode === 200, r.body);
      await q("UPDATE users SET role = 'level3', division_roles = '{\"turf\": \"level3\"}' WHERE id = $1", [ex.id]);
      await addTurns(tid, CO, [{}]);
      const s = await shareRow(tid);
      const adv = await post(ex, { action: 'advance', id: tid, shareId: Number(s.id), version: s.version, turns: 2 });
      const add = await post(ex, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [U.t1.id] });
      const lower = await post(ex, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, minLevel: 'sales' });
      const s1 = await shareRow(tid);
      assert('no longer a company admin: Share the rest, addPeople and a lower level on the company share are 403, nothing changed',
        [adv, add, lower].every(x => x.statusCode === 403 && x.body.error === W.NO_COMPANY) && s1.version === s.version && s1.through_turn === 1
          && (await peopleOn(tid)).join() === String(U.field.id), [adv.body, add.body, lower.body]);
      const raise = await post(ex, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, minLevel: 'full' });
      const s2 = await shareRow(tid);
      const rmv = await post(ex, { action: 'update', id: tid, shareId: Number(s2.id), version: s2.version, removePeople: [U.field.id] });
      const toPeople = await post(ex, { action: 'update', id: tid, shareId: Number(s2.id), version: s2.version + 1, visibility: 'people' });
      const un = await post(ex, { action: 'unshare', id: tid });
      assert('…while a raised level, removePeople, back to people only, and unshare go through',
        raise.statusCode === 200 && rmv.statusCode === 200 && toPeople.statusCode === 200 && un.statusCode === 200,
        [raise.body, rmv.body, toPeople.body, un.body]);

      const lost = await mkUser(CO, 'sh-lostdiv', { turf: 'level3', paving: 'level2' }, 'level3');
      const td = await mkConv(lost, [{}]);
      await shareNow(lost, td, { visibility: 'division', division: 'paving', minLevel: 'basic' });
      await q("UPDATE users SET division_roles = '{\"turf\": \"level3\"}' WHERE id = $1", [lost.id]);
      await addTurns(td, CO, [{}]);
      const sd = await shareRow(td);
      const advd = await post(lost, { action: 'advance', id: td, shareId: Number(sd.id), version: sd.version, turns: 2 });
      const addd = await post(lost, { action: 'update', id: td, shareId: Number(sd.id), version: sd.version, addPeople: [U.t1.id] });
      assert('an owner who lost the division: Share the rest and addPeople are 403 in the plan\'s words',
        advd.statusCode === 403 && advd.body.error === W.NO_DIVISION && addd.statusCode === 403 && addd.body.error === W.NO_DIVISION, [advd.body, addd.body]);
      const und = await post(lost, { action: 'unshare', id: td });
      assert('…and their unshare goes through', und.statusCode === 200 && !(await shareRow(td)));
      const pp = await mkConv(lost, [{}]);
      await shareNow(lost, pp, { visibility: 'people', addPeople: [U.t1.id] });
      await addTurns(pp, CO, [{}]);
      const sp = await shareRow(pp);
      const advp = await post(lost, { action: 'advance', id: pp, shareId: Number(sp.id), version: sp.version, turns: 2 });
      assert('a people-only share always passes the re-check (anyone may pick people)', advp.statusCode === 200, advp.body);
    });

    // ── Limits ───────────────────────────────────────────────────────────
    await part('Limits', async () => {
      const lim = await mkUser(CO, 'sh-limits', { turf: 'level3' }, 'level3');
      const tid = await mkConv(lim, [{}]);
      const many = await shareNow(lim, tid, { visibility: 'people', addPeople: CROWD.slice(0, 26).map(u => u.id) });
      assert('26 people in one call: 429 in the plan\'s words, nothing shared', many.statusCode === 429 && many.body.error === W.PER_CALL && !(await shareRow(tid)), many.body);
      await shareNow(lim, tid, { visibility: 'people', addPeople: CROWD.slice(0, 25).map(u => u.id) });
      let s = await shareRow(tid);
      const r2 = await post(lim, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: CROWD.slice(25, 49).map(u => u.id) });
      s = await shareRow(tid);
      assert('(49 people on it)', r2.statusCode === 200 && (await peopleOn(tid)).length === 49, r2.body);
      const [x, y] = await Promise.all([
        post(lim, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [CROWD[49].id] }),
        post(lim, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [CROWD[50].id] }),
      ]);
      assert('two tabs adding the 50th person at once: exactly one gets in', [x, y].filter(r => r.statusCode === 200).length === 1 && (await peopleOn(tid)).length === 50,
        [x.statusCode, y.statusCode]);
      s = await shareRow(tid);
      const fiftyOne = await post(lim, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [CROWD[52].id] });
      assert('the 51st person: 429 in the plan\'s words', fiftyOne.statusCode === 429 && fiftyOne.body.error === W.PEOPLE_MAX && (await peopleOn(tid)).length === 50, fiftyOne.body);
      // The hourly limit, counted in the audit after the lock.
      const t2a = await mkConv(lim, [{}]);
      const t2b = await mkConv(lim, [{}]);
      await shareNow(lim, t2a, { visibility: 'people', addPeople: [U.t1.id] });
      await shareNow(lim, t2b, { visibility: 'people', addPeople: [U.t1.id] });
      const n = Number((await q("SELECT COUNT(*)::int AS n FROM mathis_share_audit WHERE actor_id = $1 AND action IN ('share', 'update', 'advance') AND created_at > NOW() - INTERVAL '1 hour'", [lim.id]))[0].n);
      for (let i = n; i < 29; i++) await q("INSERT INTO mathis_share_audit (company_code, actor_id, action) VALUES ($1, $2, 'update')", [CO, lim.id]);
      const sa = await shareRow(t2a), sb = await shareRow(t2b);
      const [p, r] = await Promise.all([
        post(lim, { action: 'update', id: t2a, shareId: Number(sa.id), version: sa.version, addPeople: [U.t2.id] }),
        post(lim, { action: 'update', id: t2b, shareId: Number(sb.id), version: sb.version, addPeople: [U.t2.id] }),
      ]);
      const pass = [p, r].filter(z => z.statusCode === 200), refused = [p, r].filter(z => z.statusCode === 429);
      assert('two widening changes at once at 29 in the hour: exactly one passes, the other is 429 in the plan\'s words',
        pass.length === 1 && refused.length === 1 && refused[0].body.error === W.CHANGES, [p.statusCode, p.body, r.statusCode, r.body]);
      const st = await shareRow(t2a);
      const narrow = await post(lim, { action: 'update', id: t2a, shareId: Number(st.id), version: st.version, removePeople: [U.t1.id] });
      assert('at the limit, removing a person still goes through (and is counted)', narrow.statusCode === 200, narrow.body);
      const t2c = await mkConv(lim, [{}]);
      const thirty1 = await shareNow(lim, t2c, { visibility: 'people', addPeople: [U.t1.id] });
      assert('…a new share at the limit is 429', thirty1.statusCode === 429 && thirty1.body.error === W.CHANGES && !(await shareRow(t2c)), thirty1.body);
    });

    // ── New, the count, hide, seen ──────────────────────────────────────
    await part('New and the count; Remove from my list; seen', async () => {
      const O = await newOwner();
      const rd = await mkUser(CO, 'sh-reader', { turf: 'level2' }, 'level2');
      const l0 = await listFor(rd);
      const tid = await mkConv(O, [{}, {}]);
      await shareNow(O, tid, { visibility: 'people', addPeople: [rd.id] });
      const div = await mkConv(O, [{}]);
      await shareNow(O, div, { visibility: 'division', division: 'turf', minLevel: 'basic' });
      let l = await listFor(rd);
      const u0 = l0.body.sharedUnseen;
      const at = id => l.body.sharedWithMe.findIndex(x => x.id === id);
      assert('both listed and New; sharedUnseen counts only the one naming the reader', at(tid) >= 0 && at(div) >= 0
        && l.body.sharedWithMe[at(tid)].isNew && l.body.sharedWithMe[at(div)].isNew && l.body.sharedUnseen === u0 + 1
        && (await countFor(rd)).conversations === u0 + 1, [u0, l.body.sharedUnseen]);
      assert('…newest share first', at(div) === 0 && at(tid) === 1, l.body.sharedWithMe.map(x => x.id));
      const o = await open(rd, tid);
      const seen = await post(rd, { action: 'seen', id: tid, endId: o.body.endId });
      l = await listFor(rd);
      assert('seen through the end it was shown: no longer New, the count back', seen.statusCode === 200 && seen.body.seenThrough === o.body.endId
        && !l.body.sharedWithMe.find(x => x.id === tid).isNew && l.body.sharedUnseen === u0, [seen.body, l.body.sharedUnseen]);
      // Share the rest of only a hidden pair: not New.
      await addTurns(tid, CO, [{ aKeys: [{ key: `only:${O.id}` }] }]);
      let s = await shareRow(tid);
      await post(O, { action: 'advance', id: tid, shareId: Number(s.id), version: s.version, turns: 3 });
      l = await listFor(rd);
      assert('Share the rest adding only a pair they cannot see: not New', !l.body.sharedWithMe.find(x => x.id === tid).isNew && l.body.sharedUnseen === u0);
      // A clean pair, shared between their read and their seen.
      const tid2 = await mkConv(O, [{}]);
      await shareNow(O, tid2, { visibility: 'people', addPeople: [rd.id] });
      const o2 = await open(rd, tid2);
      await addTurns(tid2, CO, [{}]);
      s = await shareRow(tid2);
      await post(O, { action: 'advance', id: tid2, shareId: Number(s.id), version: s.version, turns: 2 });
      await post(rd, { action: 'seen', id: tid2, endId: o2.body.endId });
      l = await listFor(rd);
      assert('a Share the rest landing between their read and their seen stays New (seen never marks what was not shown)',
        l.body.sharedWithMe.find(x => x.id === tid2).isNew === true && Number((await markOf(rd, tid2)).seen_through_id) === o2.body.endId);
      const o3 = await open(rd, tid2);
      await post(rd, { action: 'seen', id: tid2, endId: o3.body.endId });
      const plain = await post(rd, { action: 'seen', id: tid2 });
      assert('seen with no endId: the end the server shows them now', plain.statusCode === 200 && Number(plain.body.seenThrough) === o3.body.endId, plain.body);
      const low = await post(rd, { action: 'seen', id: tid2, endId: 1 });
      assert('seen never goes back', low.statusCode === 200 && Number((await markOf(rd, tid2)).seen_through_id) === o3.body.endId, low.body);
      const over = await post(rd, { action: 'seen', id: tid2, endId: 999999999 });
      assert('…and never past what they may see now', Number(over.body.seenThrough) === o3.body.endId, over.body);
      // Hide.
      const h = await post(rd, { action: 'hide', id: tid2 });
      l = await listFor(rd);
      assert('Remove from my list: gone from the list and the count, still opens by its link', h.statusCode === 200 && !l.body.sharedWithMe.some(x => x.id === tid2)
        && (await open(rd, tid2)).statusCode === 200, h.body);
      s = await shareRow(tid2);
      await post(O, { action: 'update', id: tid2, shareId: Number(s.id), version: s.version, removePeople: [rd.id] });
      s = await shareRow(tid2);
      await post(O, { action: 'update', id: tid2, shareId: Number(s.id), version: s.version, addPeople: [rd.id] });
      l = await listFor(rd);
      assert('…being named again brings it back', l.body.sharedWithMe.some(x => x.id === tid2) && !(await markOf(rd, tid2)).hidden_at);
      // Reader actions on what is not theirs to read.
      const ownT = await mkConv(rd, [{}]);
      const notShared = await mkConv(O, [{}]);
      const outs = [];
      for (const [label, id] of [['their own conversation', ownT], ['one not shared with them', notShared]]) {
        for (const action of ['hide', 'seen']) {
          const r = await post(rd, { action, id, endId: 5 });
          outs.push(r);
          assert(`${action} on ${label}: the one 404, no mark written`, is404(r) && !(await markOf(rd, id)), r.body);
        }
      }
    });

    // ── Pins on shared conversations ───────────────────────────────────
    await part('Pins on shared conversations', async () => {
      const O = await newOwner();
      const pr = await mkUser(CO, 'sh-pinner', { turf: 'level2' }, 'level2');
      const tid = await mkConv(O, [{}]);
      await shareNow(O, tid, { visibility: 'people', addPeople: [pr.id] });
      const p = await post(pr, { action: 'pin', id: tid });
      let l = await listFor(pr);
      assert('a reader pins a conversation shared with them: 200, pinned in "shared with me", not in their own list',
        p.statusCode === 200 && p.body.pinned === true && l.body.sharedWithMe.find(x => x.id === tid).pinned === true && !l.body.threads.some(x => x.id === tid), [p.body, l.body]);
      const o = await open(pr, tid);
      assert('…and GET ?shared=N says pinned', o.body.pinned === true);
      const withheld = await mkConv(O, [{ aKeys: [{ key: `only:${O.id}` }] }]);
      await shareNow(O, withheld, { visibility: 'people', addPeople: [pr.id] });
      const pw = await post(pr, { action: 'pin', id: withheld });
      const uw = await post(pr, { action: 'unpin', id: withheld });
      const hw = await post(pr, { action: 'hide', id: withheld });
      assert('pin, unpin and hide of one with nothing they may see: the one 404 each', is404(pw) && is404(uw) && is404(hw) && !(await markOf(pr, withheld)));
      await post(O, { action: 'unshare', id: tid });
      l = await listFor(pr);
      assert('unshared: the pin is kept, but not listed', (await markOf(pr, tid)).pinned_at !== null && !l.body.sharedWithMe.some(x => x.id === tid));
      assert('…and unpin is the one 404 for it, the pin kept', is404(await post(pr, { action: 'unpin', id: tid })) && (await markOf(pr, tid)).pinned_at !== null);
      const own = [];
      for (let i = 0; i < 19; i++) { const t = await mkConv(pr, [{}]); own.push(t); await post(pr, { action: 'pin', id: t }); }
      const twentieth = await mkConv(pr, [{}]);
      const p20 = await post(pr, { action: 'pin', id: twentieth });
      assert('the limit counts only pins they can open: with 19 own and the kept one, a 20th own pin goes in', p20.statusCode === 200, p20.body);
      await shareNow(O, tid, { visibility: 'people', addPeople: [pr.id] });
      l = await listFor(pr);
      assert('re-shared: listed again, pinned', l.body.sharedWithMe.find(x => x.id === tid) && l.body.sharedWithMe.find(x => x.id === tid).pinned === true);
      const tid3 = await mkConv(O, [{}]);
      await shareNow(O, tid3, { visibility: 'people', addPeople: [pr.id] });
      const full = await post(pr, { action: 'pin', id: tid3 });
      assert('…and now it counts: a pin past 20 is refused', full.statusCode === 409, full.body);
      const un = await post(pr, { action: 'unpin', id: tid });
      assert('unpinning the shared one works', un.statusCode === 200 && un.body.pinned === false && (await markOf(pr, tid)).pinned_at === null, un.body);
    });

    // ── Review fixes (sharing PR 4, round 2) ───────────────────────────
    // Conversations made in bulk: n of them, each one tracked turn whose
    // answer carries aKey (if any), each shared as given, written straight
    // into the tables (no hourly limit, one statement each). → thread ids
    async function bulkShared(owner, n, { visibility = 'company', division = null, minLevel = 'sales', aKey = null, aDetail = null } = {}) {
      const ids = (await q(`INSERT INTO mathis_threads (company_code, user_id, division, turns)
        SELECT $1, $2, 'all', 1 FROM generate_series(1, $3) RETURNING id`, [CO, owner.id, n])).map(r => Number(r.id));
      await q(`INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded)
        SELECT x.tid, r.role, 'Sample bulk ' || r.role, 'all', 1, TRUE
        FROM unnest($1::bigint[]) x(tid), (VALUES ('user', 0), ('assistant', 1)) r(role, o) ORDER BY x.tid, r.o`, [ids]);
      await q(`INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key)
        SELECT id, thread_id, $2, 'ver', $3 FROM mathis_messages WHERE thread_id = ANY($1::bigint[])`, [ids, CO, VER]);
      if (aKey) {
        await q(`INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key, detail)
          SELECT id, thread_id, $2, 'd0', $3, $4::jsonb FROM mathis_messages WHERE thread_id = ANY($1::bigint[]) AND role = 'assistant'`,
          [ids, CO, aKey, aDetail ? JSON.stringify(aDetail) : null]);
      }
      await q(`INSERT INTO mathis_thread_shares (thread_id, company_code, owner_id, visibility, division, min_level, through_turn, through_message_id)
        SELECT x.tid, $2, $3, $4, $5, $6, 1, (SELECT MAX(m.id) FROM mathis_messages m WHERE m.thread_id = x.tid)
        FROM unnest($1::bigint[]) x(tid)`, [ids, CO, owner.id, visibility, division, minLevel]);
      return ids;
    }
    // A conversation of n clean tracked turns in one go; pair `paving` (if
    // given) names Paving in its answer.
    async function longConv(owner, n, paving = null) {
      const tid = await mkConv(owner, []);
      await q(`WITH m AS (
          INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded)
          SELECT $1, r.role, 'Sample long ' || r.role || ' ' || g, 'all', g, TRUE
          FROM generate_series(1, $4) g, (VALUES ('user', 0), ('assistant', 1)) r(role, o) ORDER BY g, r.o
          RETURNING id, role, turn_no)
        INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key)
        SELECT id, $1, $2, x.ref, x.k FROM m, (VALUES ('ver', $3), ('d0', 'n:paving')) x(ref, k)
        WHERE x.ref = 'ver' OR (m.role = 'assistant' AND m.turn_no = $5::int)`, [tid, CO, VER, n, paving]);
      await q('UPDATE mathis_threads SET turns = $2 WHERE id = $1', [tid, n]);
      return tid;
    }
    // How many of one conversation's messages a call read in phase 1 (its
    // keys statements' rows), through a driver that keeps what they return.
    function reading() {
      const got = [];
      const f = (strings, ...values) => nsql(strings, ...values).then(rows => {
        if (/mathis_turn_sources/.test(strings.join(''))) got.push(rows || []);
        return rows;
      });
      f.transaction = nsql.transaction;
      return { f, read: tid => new Set([].concat(...got).filter(r => Number(r.thread_id) === tid && r.id != null).map(r => Number(r.id))).size };
    }

    await part('People in one call are counted as numbers: 3 to 9 people share, 100 do not', async () => {
      const O = await newOwner();
      const people = n => CROWD.slice(0, n).map(u => u.id);
      for (const n of [3, 9]) {
        const tid = await mkConv(O, [{}]);
        const r = await shareNow(O, tid, { visibility: 'people', addPeople: people(n) });
        assert(`sharing with ${n} people at once: 200, all ${n} on it`, r.statusCode === 200 && (await peopleOn(tid)).length === n, r.body);
      }
      const tu = await mkConv(O, [{}]);
      await shareNow(O, tu, { visibility: 'people', addPeople: [U.t1.id] });
      let s = await shareRow(tu);
      const up = await post(O, { action: 'update', id: tu, shareId: Number(s.id), version: s.version, addPeople: people(3) });
      assert('adding 3 people in one change: 200, 4 on it', up.statusCode === 200 && (await peopleOn(tu)).length === 4, up.body);
      s = await shareRow(tu);
      const up5 = await post(O, { action: 'update', id: tu, shareId: Number(s.id), version: s.version, addPeople: CROWD.slice(3, 8).map(u => u.id) });
      assert('…then adding 5 more in one change: 200, 9 on it', up5.statusCode === 200 && (await peopleOn(tu)).length === 9, up5.body);
      s = await shareRow(tu);
      const up26 = await post(O, { action: 'update', id: tu, shareId: Number(s.id), version: s.version, addPeople: CROWD.slice(8, 34).map(u => u.id) });
      assert('…and adding 26 in one change is still 429 in the plan\'s words, nothing changed',
        up26.statusCode === 429 && up26.body.error === W.PER_CALL && (await peopleOn(tu)).length === 9 && (await shareRow(tu)).version === s.version, up26.body);
      const td = await mkConv(O, [{}]);
      const dv = await shareNow(O, td, { visibility: 'division', division: 'turf', minLevel: 'basic', addPeople: people(7) });
      assert('a division share with 7 people named beside it: 200', dv.statusCode === 200 && (await peopleOn(td)).length === 7, dv.body);
      const extra = [];
      for (let i = CROWD.length + 1; i <= 100; i++) extra.push(await mkUser(CO, `sh-crowd-${String(i).padStart(3, '0')}`, { turf: 'level1' }, 'level1'));
      const hundred = CROWD.concat(extra).slice(0, 100).map(u => u.id);
      const tb = await mkConv(O, [{}]);
      const big = await shareNow(O, tb, { visibility: 'people', addPeople: hundred });
      assert('100 people in one call: 429 in the plan\'s words, and nothing at all is written (no share, nobody on it, no audit row)',
        big.statusCode === 429 && big.body.error === W.PER_CALL && !(await shareRow(tb)) && (await peopleOn(tb)).length === 0 && (await audits(tb)).length === 0, big.body);
      assert('…so the hundredth person cannot open it', is404(await open(extra[extra.length - 1], tb)));
    });

    await part('The audit counts the people a change actually added and removed', async () => {
      const O = await newOwner();
      const tid = await mkConv(O, [{}]);
      await shareNow(O, tid, { visibility: 'people', addPeople: [U.t1.id] });
      let s = await shareRow(tid);
      const r = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [U.t1.id], removePeople: [U.t2.id, U.t3.id] });
      const a1 = (await audits(tid, 'update')).pop();
      assert('naming again someone already on it and removing two who are not: added 0, removed 0',
        r.statusCode === 200 && a1 && a1.detail.added === 0 && a1.detail.removed === 0, [r.body, a1 && a1.detail]);
      s = await shareRow(tid);
      await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [U.t2.id], removePeople: [U.t1.id] });
      const a2 = (await audits(tid, 'update')).pop();
      assert('…one added and one removed: 1 and 1', a2 && a2.detail.added === 1 && a2.detail.removed === 1, a2 && a2.detail);
    });

    await part('Changes the rules refuse, one at a time', async () => {
      const O = await newOwner();
      const tid = await mkConv(O, [{}]);
      await shareNow(O, tid, { visibility: 'people', addPeople: [U.t1.id] });
      const s = await shareRow(tid);
      const co1 = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, visibility: 'company' });
      const co2 = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, visibility: 'company', minLevel: 'basic' });
      const after = await shareRow(tid);
      assert('a level 3 owner who is not a company admin turning a people share into a company share: 403, nothing changed',
        [co1, co2].every(r => r.statusCode === 403 && r.body.error === W.NO_COMPANY) && after.visibility === 'people' && after.version === s.version, [co1.body, co2.body]);
      const stale = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version + 7, visibility: 'company' });
      assert('…sent from a stale tab too: the 403 comes before the stale-tab 409', stale.statusCode === 403 && stale.body.error === W.NO_COMPANY, stale.body);
      const both = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [U.t2.id], removePeople: [U.t2.id] });
      assert('adding and removing the same person in one change: 400, nothing changed', both.statusCode === 400 && (await shareRow(tid)).version === s.version, both.body);
      const tp = await mkConv(O, [{}]);
      await shareNow(O, tp, { visibility: 'division', division: 'turf', minLevel: 'full' });
      const sp = await shareRow(tp);
      const mv = await post(O, { action: 'update', id: tp, shareId: Number(sp.id), version: sp.version, visibility: 'division', division: 'paving' });
      const mvd = await shareRow(tp);
      assert('moved to a new audience with no level sent (Turf from level 3 to Paving, the owner Paving level 2): the default there, level 1',
        mv.statusCode === 200 && mvd.division === 'paving' && mvd.min_level === 'basic', [mv.body, mvd]);
      const self = await call({ token: O.token, query: { people: '1', q: O.username } });
      assert('a name search starting with the caller\'s own name never returns the caller', self.statusCode === 200 && !self.body.people.some(p => p.id === O.id), self.body);
    });

    await part('Reader marks: hide unpins, a new share brings a reader back, seen needs something visible', async () => {
      const O = await newOwner();
      const rd = await mkUser(CO, 'sh-marks', { turf: 'level2' }, 'level2');
      const tid = await mkConv(O, [{}]);
      await shareNow(O, tid, { visibility: 'people', addPeople: [rd.id] });
      await post(rd, { action: 'pin', id: tid });
      const h = await post(rd, { action: 'hide', id: tid });
      const mk = await markOf(rd, tid);
      assert('Remove from my list on a pinned one: removed and unpinned', h.statusCode === 200 && mk.hidden_at && mk.pinned_at === null, mk);
      await post(O, { action: 'unshare', id: tid });
      const again = await shareNow(O, tid, { visibility: 'people', addPeople: [rd.id] });
      assert('…stopped sharing, then shared again naming them: back in their list', again.statusCode === 200
        && (await sharedWith(rd)).some(x => x.id === tid) && !(await markOf(rd, tid)).hidden_at, again.body);
      const none = await mkConv(O, [{ aKeys: [{ key: `only:${O.id}` }] }]);
      await shareNow(O, none, { visibility: 'people', addPeople: [rd.id] });
      const s1 = await post(rd, { action: 'seen', id: none, endId: 5 });
      const s2 = await post(rd, { action: 'seen', id: none });
      assert('seen on a conversation shared with them of which they can see nothing: the one 404, no mark', is404(s1) && is404(s2) && !(await markOf(rd, none)), [s1.body, s2.body]);
      const R = await authzOf(rd);
      const m = (id, role, turnNo, keys = [{ ref: 'ver', key: VER }]) => ({ id, role, turnNo, sourcesRecorded: true, accessMark: null, keys });
      const off = share.cutFor([m(1, 'user', 1), m(2, 'assistant', 2), m(3, 'user', 3), m(4, 'assistant', 3)], R, {}, { company_code: CO });
      const loose = share.cutFor([m(1, 'user', 1, []), m(2, 'assistant', 1)], R, {}, { company_code: CO });
      const fine = share.cutFor([m(1, 'user', 1), m(2, 'assistant', 1)], R, {}, { company_code: CO });
      assert('the cut pairs a question with its own answer only: a different turn, or an untracked question, stops it', off.pairs === 0 && loose.pairs === 0 && fine.pairs === 1, [off, loose, fine]);
    });

    await part('A shared pin the reader cannot open now, or removed from their list, takes none of their 20', async () => {
      const O = await newOwner();
      const own19 = async u => { for (let i = 0; i < 19; i++) await post(u, { action: 'pin', id: await mkConv(u, [{}]) }); };
      // A library file the first answer quoted, re-filed narrower.
      const rd = await mkUser(CO, 'sh-stuckpin', { turf: 'level1' }, 'level1');
      const [doc] = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, visibility, division, min_level, title, filename, size_bytes, part_count, status)
        VALUES ($1, $2, 'division', 'turf', 'basic', 'Sample filed notes', 'sample.txt', 10, 1, 'ready') RETURNING id`, [CO, O.id]);
      const tid = await mkConv(O, [{ aKeys: [{ key: `doc:${doc.id}` }] }, {}]);
      await shareNow(O, tid, { visibility: 'division', division: 'turf', minLevel: 'basic' });
      const p = await post(rd, { action: 'pin', id: tid });
      await q("UPDATE mathis_library_docs SET min_level = 'full' WHERE id = $1", [doc.id]);
      const l = await listFor(rd);
      assert('(pinned, then its file re-filed for level 3: not listed, unpin is the one 404, the pin kept)', p.statusCode === 200
        && !l.body.sharedWithMe.some(x => x.id === tid) && is404(await post(rd, { action: 'unpin', id: tid })) && (await markOf(rd, tid)).pinned_at !== null);
      await own19(rd);
      const p20 = await post(rd, { action: 'pin', id: await mkConv(rd, [{}]) });
      assert('with 19 own pins beside it, a 20th own pin goes in: the one they cannot open is not counted', p20.statusCode === 200, p20.body);
      await q("UPDATE mathis_library_docs SET min_level = 'basic' WHERE id = $1", [doc.id]);
      const back = await listFor(rd);
      assert('…filed back for level 1: listed and pinned again', back.body.sharedWithMe.some(x => x.id === tid && x.pinned === true));
      // A level lost: job money in the first answer.
      const rd3 = await mkUser(CO, 'sh-demoted', { turf: 'level3' }, 'level3');
      const tm = await mkConv(O, [{ aKeys: [{ key: 'f:turf:full', detail: { parts: ['jobs.identity', 'jobs.money'] } }] }]);
      await shareNow(O, tm, { visibility: 'division', division: 'turf', minLevel: 'basic' });
      const pm = await post(rd3, { action: 'pin', id: tm });
      await own19(rd3);
      await q("UPDATE users SET role = 'level2', division_roles = '{\"turf\": \"level2\"}' WHERE id = $1", [rd3.id]);
      const pm20 = await post(rd3, { action: 'pin', id: await mkConv(rd3, [{}]) });
      assert('a reader dropped below what its first answer needs: their 20th own pin goes in', pm.statusCode === 200 && pm20.statusCode === 200, [pm.body, pm20.body]);
      // Removed from their list in one tab, pinned from another.
      const rh = await mkUser(CO, 'sh-hidepin', { turf: 'level2' }, 'level2');
      const th = await mkConv(O, [{}]);
      await shareNow(O, th, { visibility: 'people', addPeople: [rh.id] });
      await post(rh, { action: 'hide', id: th });
      const ph = await post(rh, { action: 'pin', id: th });
      assert('pinning one they removed from their list: the one 404, not pinned', is404(ph) && (await markOf(rh, th)).pinned_at === null, ph.body);
      await q('UPDATE mathis_thread_marks SET pinned_at = NOW() WHERE user_id = $1 AND thread_id = $2', [rh.id, th]);
      await own19(rh);
      const ph20 = await post(rh, { action: 'pin', id: await mkConv(rh, [{}]) });
      assert('…and a removed one left pinned (two tabs at once) is not counted either', ph20.statusCode === 200, ph20.body);
      // One they can open counts.
      const rk = await mkUser(CO, 'sh-pincount', { turf: 'level2' }, 'level2');
      const tk = await mkConv(O, [{}]);
      await shareNow(O, tk, { visibility: 'people', addPeople: [rk.id] });
      const pk = await post(rk, { action: 'pin', id: tk });
      await own19(rk);
      const pk20 = await post(rk, { action: 'pin', id: await mkConv(rk, [{}]) });
      assert('a shared pin they can open counts: with it and 19 own, the next own pin is refused (409)', pk.statusCode === 200 && pk20.statusCode === 409, [pk.body, pk20.body]);
    });

    await part('"Shared with me" keeps the newest the reader can see: shares they can see nothing of take no place', async () => {
      const O = await newOwner();
      const rd = await mkUser(CO, 'sh-crowded', { turf: 'level1' }, 'level1');
      const named = await mkConv(O, [{}]);
      await shareNow(O, named, { visibility: 'people', addPeople: [rd.id] });
      const before = await listFor(rd);
      assert('(named on one: listed, New, counted)', before.body.sharedWithMe.some(x => x.id === named && x.isNew) && before.body.sharedUnseen === 1);
      const hidden = await bulkShared(U.host, 125, { aKey: `only:${U.host.id}` });
      const l = await listFor(rd);
      assert('after 125 newer company shares whose first answer they may not see: still listed, New and counted',
        l.statusCode === 200 && l.body.sharedWithMe.some(x => x.id === named && x.isNew) && l.body.sharedUnseen === 1
          && !l.body.sharedWithMe.some(x => hidden.includes(x.id)), [l.body.sharedWithMe.length, l.body.sharedUnseen]);
      assert('…and the count agrees', (await countFor(rd)).conversations === 1);
      const shown = await bulkShared(U.host, 61);
      const l2 = await listFor(rd);
      assert('61 newer ones they can see: the newest 60 listed, newest first, and the older named one past them is not',
        l2.body.sharedWithMe.length === 60 && l2.body.sharedWithMe.every(x => shown.includes(x.id)) && !l2.body.sharedWithMe.some(x => x.id === shown[0])
          && l2.body.sharedWithMe[0].id === shown[shown.length - 1], l2.body.sharedWithMe.length);
      await q('DELETE FROM mathis_thread_shares WHERE thread_id = ANY($1::bigint[])', [hidden.concat(shown)]);
    });

    await part('The list reads first pairs, and of a share seen before only the pair after what was seen', async () => {
      const O = await newOwner();
      const rd = await mkUser(CO, 'sh-partly', { turf: 'level2' }, 'level2');
      const R = await authzOf(rd);
      const cut = await longConv(O, 40, 2);
      await shareNow(O, cut, { visibility: 'people', addPeople: [rd.id] });
      let r = reading();
      let n = await share.sharedCount(r.f, R);
      assert('never seen: the count reads its first pair only, and it is New', r.read(cut) === 2 && n === 1, [r.read(cut), n]);
      const o = await open(rd, cut);
      await post(rd, { action: 'seen', id: cut, endId: o.body.endId });
      r = reading();
      n = await share.sharedCount(r.f, R);
      assert('seen, but cut for them at pair 2 (it names Paving): the count reads 4 of its 80 messages, and it is not New', o.body.cut === true && r.read(cut) === 4 && n === 0, [r.read(cut), n]);
      let s = await shareRow(cut);
      await addTurns(cut, CO, [{}]);
      await post(O, { action: 'advance', id: cut, shareId: Number(s.id), version: s.version, turns: 41 });
      r = reading();
      n = await share.sharedCount(r.f, R);
      assert('…Share the rest past their cut: still 4 read, still not New', r.read(cut) === 4 && n === 0, [r.read(cut), n]);
      await q("UPDATE users SET division_roles = '{\"turf\": \"level2\", \"paving\": \"level2\"}' WHERE id = $1", [rd.id]);
      const R2 = await authzOf(rd);
      const l = await listFor(rd);
      assert('given Paving: the pair after what they saw is cleared, so it is read from its start and is New',
        l.body.sharedWithMe.find(x => x.id === cut).isNew === true && l.body.sharedUnseen === 1 && (await share.sharedCount(nsql, R2)) === 1);
      const o2 = await open(rd, cut);
      await post(rd, { action: 'seen', id: cut, endId: o2.body.endId });
      r = reading();
      n = await share.sharedCount(r.f, R2);
      assert('…seen to its end: its first pair only, not New', o2.body.cut === false && r.read(cut) === 2 && n === 0, [r.read(cut), n]);
      const long = await longConv(O, 205);
      await shareNow(O, long, { visibility: 'people', addPeople: [rd.id] });
      const ol = await open(rd, long);
      await post(rd, { action: 'seen', id: long, endId: ol.body.endId });
      r = reading();
      n = await share.sharedCount(r.f, R2);
      assert('205 pairs, seen through the 200th: 4 of its 410 messages read, not New', ol.body.truncated === true && r.read(long) === 4 && n === 0, [r.read(long), n]);
    });

    // ── Sharing fails, the list does not ────────────────────────────────
    await part('When sharing cannot be read, the list still answers as before', async () => {
      const rd = await mkUser(CO, 'sh-brokenlist', { turf: 'level2' }, 'level2');
      const ownT = await mkConv(rd, [{ q: 'Sample own question' }]);
      const real = realNeon.neonConfig.fetchFunction;
      realNeon.neonConfig.fetchFunction = async (url, init) => {
        const b = JSON.parse(init.body);
        if (!Array.isArray(b.queries) && /mathis_thread_shares/.test(b.query)) return new Response(JSON.stringify({ message: 'connection lost' }), { status: 400 });
        return real(url, init);
      };
      let r;
      try { r = await listFor(rd); } finally { realNeon.neonConfig.fetchFunction = real; }
      assert('threads 200 and unchanged; sharedWithMe, sharedUnseen and share left out',
        r.statusCode === 200 && r.body.threads.length === 1 && r.body.threads[0].id === ownT && !('sharedWithMe' in r.body) && !('sharedUnseen' in r.body)
          && !('share' in r.body.threads[0]), r.body);
    });

    // ── A preview deploy ────────────────────────────────────────────────
    await part('On a preview deploy, sharing is off', async () => {
      const O = await newOwner();
      const rd = await mkUser(CO, 'sh-preview', { turf: 'level2' }, 'level2');
      const tid = await mkConv(O, [{}]);
      await shareNow(O, tid, { visibility: 'people', addPeople: [rd.id] });
      await post(rd, { action: 'pin', id: tid });
      const fresh = await mkConv(O, [{}]);
      process.env.VERCEL_ENV = 'preview';
      try {
        const before = LOG.length;
        const sh = await shareNow(O, fresh, { visibility: 'people', addPeople: [rd.id] });
        const s = await shareRow(tid);
        const up = await post(O, { action: 'update', id: tid, shareId: Number(s.id), version: s.version, addPeople: [U.t1.id] });
        const adv = await post(O, { action: 'advance', id: tid, shareId: Number(s.id), version: s.version, turns: 1 });
        assert('share, update and Share the rest: 403 "Sharing is off on a test copy.", nothing read or written',
          [sh, up, adv].every(r => r.statusCode === 403 && r.body.error === W.OFF) && !(await shareRow(fresh)) && (await shareRow(tid)).version === s.version
            && !LOG.slice(before).some(x => /mathis_thread_shares/.test(x.text) && /INSERT|UPDATE/.test(x.text)), [sh.body, up.body, adv.body]);
        assert('?shared=N: the one 404', is404(await open(rd, tid)));
        const l = await listFor(rd);
        assert('the list: sharedWithMe [] and sharedUnseen 0', l.statusCode === 200 && Array.isArray(l.body.sharedWithMe) && l.body.sharedWithMe.length === 0 && l.body.sharedUnseen === 0, l.body);
        assert('the count: 0', (await countFor(rd)).conversations === 0);
        assert('pin, unpin, hide and seen of a shared conversation: the one 404', is404(await post(rd, { action: 'pin', id: tid })) && is404(await post(rd, { action: 'unpin', id: tid }))
          && is404(await post(rd, { action: 'hide', id: tid })) && is404(await post(rd, { action: 'seen', id: tid, endId: 1 })));
        const ownPin = await mkConv(rd, [{}]);
        assert('pins on one\'s own still work', (await post(rd, { action: 'pin', id: ownPin })).statusCode === 200);
        const un = await post(O, { action: 'unshare', id: tid });
        assert('unshare still works (it only narrows)', un.statusCode === 200 && !(await shareRow(tid)), un.body);
      } finally { delete process.env.VERCEL_ENV; }
    });

    section('One 404 body, byte for byte, for everything that cannot be opened or changed');
    assert('every 404 seen on the new calls had the same body', NOT_FOUND.size === 1 && [...NOT_FOUND][0] === NOT_AVAILABLE_BODY, [...NOT_FOUND]);

    section('Company scope');
    assert('every statement that touched a sharing table or the marks bound the caller\'s company, and only it',
      EXPECT.count > 50 && EXPECT.violations.length === 0, `${EXPECT.count} checked; ` + EXPECT.violations.slice(0, 4).join(' | '));
    assert('no statement ever deleted a mark or an audit row', !LOG.some(s => /DELETE FROM mathis_thread_marks|DELETE FROM mathis_share_audit|UPDATE mathis_share_audit/.test(s.text)));
  } catch (e) {
    assert('the suite ran to the end', false, e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e));
  } finally {
    await q('DELETE FROM companies WHERE code = ANY($1)', [[CO, CO2]]).catch(() => {});
    await q("DELETE FROM users WHERE username LIKE 'sh-%'").catch(() => {});
    await q("DELETE FROM project_documents WHERE id = 'sample-file-1'").catch(() => {});
    await pgc.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
