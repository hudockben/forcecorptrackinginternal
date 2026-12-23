#!/usr/bin/env node
'use strict';
/**
 * Mathis makes a document (C): its drafts, end to end against a real
 * Postgres. api/lib/doc-make.js (insertDraft, readDraft, sweepDrafts),
 * GET /api/ai/mathis-library?draft=, the cron's draft part and the schema
 * block in neon-schema.sql.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-mathis-make-sql.js
 *      The database must exist with auth-schema.sql and neon-schema.sql
 *      loaded; this file applies both twice more. It makes and removes two
 *      companies of its own (MAKETEST, MAKEOTHER) and refuses a database
 *      whose name lacks "test". The real Neon driver runs over a bridge to
 *      Postgres, so sql.transaction is a real transaction.
 *
 * What it holds the drafts to:
 *   - the block is additive and splitter-safe, applies twice, and applies
 *     over tables the first push created;
 *   - a draft lives 24 hours: an expired one is never read; the sweep takes
 *     expired drafts with their parts and text, 100 at a time, stops at its
 *     time guard and says how much it took; deleting the conversation takes
 *     its drafts;
 *   - the 51st draft of a day and the draft past 25 MB live are refused in
 *     the owner's words; two makes sent at once at 49 drafts (or at 24.9 MB)
 *     give one draft and one refusal; the same turn sent twice gives the
 *     same draft, counted once;
 *   - only its maker opens a draft: another login, another company, an
 *     expired draft, an id that is not there and a part past the end all
 *     answer one 404; the other company's branding and figures are never in
 *     this company's file;
 *   - its maker's access now must still cover what it was made from: a level
 *     dropped, a division removed or the library gone and no bytes are sent;
 *     a draft made on a preview (no keys) is judged by the access mark; a
 *     draft whose parts are not all there is not read;
 *   - made_from_tier is always set; on a preview the keys are only the
 *     maker's and keys_tracked is false.
 *
 * Each guard names a deliberate break (a read without owner_id, a read that
 * skips the judgement) and shows the check catches it.
 *
 * Fixtures are invented (companies MAKETEST/MAKEOTHER, logins mk-*, "Sample
 * Turf Co.", "Test Driver A"); nothing here reaches a model or the network.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_make_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mathis-make-secret';
process.env.DATABASE_URL = 'postgresql://stub:stub@stub.invalid/neondb';
delete process.env.ANTHROPIC_API_KEY;
delete process.env.VERCEL_ENV;

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const section = t => console.log('\n' + t);
const J = v => JSON.stringify(v);

const pool = new Pool({ connectionString: URL_, max: 12 });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

// The real driver over a bridge to Postgres (scripts/test-mathis-library-folders.js's).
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

const jwt = require('jsonwebtoken');
let dm = null, dmError = null;
try { dm = require(root('api/lib/doc-make.js')); } catch (e) { dmError = e; }
const share = require(root('api/lib/mathis-share.js'));
const data = require(root('api/lib/mathis-data'));
const auth = require(root('api/lib/auth.js'));
const mctx = require(root('api/lib/mathis-context.js'));
const libraryHandler = require(root('api/ai/mathis-library.js'));
const { extractText } = require(root('api/lib/doc-text.js'));

const DM_PATH = root('api/lib/doc-make.js');
function variant(from, to) {
  const src = fs.readFileSync(DM_PATH, 'utf8');
  if (!src.includes(from)) throw new Error(`the break's marker moved: ${from}`);
  const m = new Module(DM_PATH, module);
  m.filename = DM_PATH;
  m.paths = Module._nodeModulePaths(path.dirname(DM_PATH));
  m._compile(src.replace(from, to), DM_PATH);
  return m.exports;
}

const REAL_ERROR = console.error;
const LOGGED = [];
async function quiet(fn) {
  console.error = (...a) => { LOGGED.push(a.map(String).join(' ')); };
  try { return await fn(); } finally { console.error = REAL_ERROR; }
}
async function part(name, fn) {
  try { await fn(); } catch (e) { ok(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : String(e)); }
}

const CO = 'MAKETEST', CO2 = 'MAKEOTHER';
const IDS = {}, TOKENS = {};
const PEOPLE = {
  'mk-owner': { co: CO, roles: { trucking: 'level3', turf: 'level3' }, role: 'level3' },
  'mk-other': { co: CO, roles: { trucking: 'level3', turf: 'level3' }, role: 'level3' },
  'mk-far':   { co: CO2, roles: { trucking: 'level3', turf: 'admin' }, role: 'admin' },
};
const MB = 1024 * 1024;

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
}
async function getDraft(as, id, part) {
  const res = fakeRes();
  const query = { draft: String(id) };
  if (part != null) query.part = String(part);
  await quiet(() => libraryHandler({ method: 'GET', query, headers: { authorization: 'Bearer ' + TOKENS[as] } }, res));
  return res;
}
/** The login as every endpoint sees it now: the account read again. */
async function authzOf(as) {
  const r = await auth.authenticate({ headers: { authorization: 'Bearer ' + TOKENS[as] } });
  return r.payload ? mctx.authzFrom(r.payload) : null;
}
const setRoles = (as, roles) => q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[as]]);
const mkThread = async (as, company = CO) => Number((await q(
  'INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, $3) RETURNING id', [company, IDS[as], 'all']))[0].id);

/** A turn as the chat sets one up (api/ai/mathis.js), with this turn's query_data results. */
async function turnFor(as, threadId, turnId, inputs, o = {}) {
  const authz = await authzOf(as);
  const ledger = share.newLedger({ ownerId: authz.userId, authz });
  const c = { sql, companyCode: authz.companyCode, authz, division: null, previews: true, browses: true, turnResults: [] };
  for (const input of inputs) {
    const call = ledger.call();
    const out = await quiet(() => data.runQuery(c, input));
    call.took(out);
    if (out && out.digest && out.made) c.turnResults.push({ handle: `q${c.turnResults.length + 1}`, dataset: out.digest.dataset, made: out.made, digest: out.digest });
  }
  c.makeTurn = Object.assign({ startedAt: Date.now(), wallBudgetMs: 280000, now: () => Date.now(), ledger, attachments: [],
    replayedAnswerIds: [], historyIds: [], threadId, turnId, planTurn: false, sink: null, made: false,
    message: 'make a spreadsheet of the intercompany entries', question: 'make a spreadsheet of the intercompany entries',
    focusDivisions: [], pageDivision: null }, o);
  return c;
}
const IC_QUERY = { dataset: 'intercompany_billing', columns: ['date', 'source', 'customer_total', 'driver', 'haul_fee'] };
const SHEET = { format: 'xlsx', title: 'Intercompany entries', kind: 'report', blocks: [{ type: 'table', handle: 'q1' }] };
async function make(as, threadId, turnId, input = SHEET, o = {}, mod = dm) {
  const c = await turnFor(as, threadId, turnId, [IC_QUERY], o);
  return { c, out: await quiet(() => mod.run(c, input)) };
}
async function bytesOf(as, id) {
  const meta = await getDraft(as, id);
  if (meta.statusCode !== 200) return { meta };
  const parts = [];
  for (let k = 0; k < meta.body.draft.partCount; k++) {
    const r = await getDraft(as, id, k);
    if (r.statusCode !== 200) return { meta, fail: r };
    parts.push(Buffer.from(r.body.data, 'base64'));
  }
  return { meta, buf: Buffer.concat(parts) };
}
const usageOf = async as => Number(((await q('SELECT made_drafts FROM mathis_usage WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE',
  [PEOPLE[as].co, IDS[as]]))[0] || {}).made_drafts || 0);
/** A stand-in draft row (no file behind it), for the counts and the sweep. */
async function plantDraft(as, threadId, o = {}) {
  const r = await q(`INSERT INTO mathis_made_drafts (company_code, owner_id, thread_id, turn_id, format, title, filename, content_type,
      size_bytes, sha256, part_count, made_from_tier, made_keys, keys_tracked, access_mark, expires_at)
    VALUES ($1, $2, $3, $4, 'csv', 'Planted', 'Planted.csv', 'text/csv', $5, 'x', 1, 'sales', '[]'::jsonb, FALSE, NULL, $6) RETURNING id`,
  [PEOPLE[as].co, IDS[as], threadId, o.turnId || `plant-${crypto.randomBytes(6).toString('hex')}`, o.size || 10,
    o.expires || new Date(Date.now() + 3600e3)]);
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_made_draft_parts (draft_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, PEOPLE[as].co, Buffer.from('x')]);
  await q('INSERT INTO mathis_made_draft_text (draft_id, company_code, chunk_no, text) VALUES ($1, $2, 0, $3)', [id, PEOPLE[as].co, 'x']);
  return id;
}

async function cleanUp() {
  for (const co of [CO, CO2]) {
    await q('DELETE FROM mathis_made_drafts WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [co]).catch(() => {});
    await q('DELETE FROM mathis_threads WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_usage WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM company_branding WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}

const IC_ENTRIES = (planted) => [
  { id: 'i1', source: 'trucking', source_id: 'tr-1', company_name: 'Test Company One', customer: 'Test Customer One',
    actual_date: '2026-12-02', total_hours: 10, total: 1500, haul_fee: 150, driver: 'Test Driver B' },
  { id: 'i2', source: 'dust', source_id: 'dc-1', company_name: 'Test Company Two', customer: 'Test Customer Two',
    actual_date: '2026-12-03', total_hours: 4, total: planted, v1_total: 400, gallons_ub: 50, driver: 'Test Driver A', haul_fee: 77 },
];
const PNG_2x2 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGPU+M8ABEwMQMDIwMDAAAAhGQGV+0kN8gAAAABJRU5ErkJggg==';

(async () => {
  if (!dm) {
    ok('api/lib/doc-make.js loads', false, dmError && dmError.message.split('\n')[0]);
    for (const n of ['the draft tables', 'the limits', 'only its maker opens a draft', 'access now covers it', 'the sweep']) ok(n, false, 'missing');
    console.log(`\n${passed} passed, ${failed} failed`);
    await pool.end();
    process.exit(1);
  }
  try {
    // ── The schema ─────────────────────────────────────────────────────────
    section('The schema block, the way every deploy applies it');
    await part('schema', async () => {
      const statementsIn = file => fs.readFileSync(root(file), 'utf8')
        .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
        .split(';').map(s => s.trim()).filter(Boolean);
      const all = [...statementsIn('auth-schema.sql'), ...statementsIn('neon-schema.sql')];
      const mine = all.filter(s => /mathis_made_draft/.test(s) || /^ALTER TABLE mathis_usage\s+ADD COLUMN IF NOT EXISTS made_drafts\b/.test(s));
      ok('the block: 3 tables, 2 indexes, the card\'s lines and the day\'s count (7 statements)', mine.length === 7, mine.map(s => s.slice(0, 70)).join(' | '));
      ok('…each additive: CREATE TABLE/INDEX IF NOT EXISTS or ADD COLUMN IF NOT EXISTS',
        mine.every(s => /^CREATE TABLE IF NOT EXISTS mathis_made_draft(s|_parts|_text) \(/.test(s)
          || /^CREATE (UNIQUE )?INDEX IF NOT EXISTS mathis_made_drafts_(turn|live)_idx\s+ON mathis_made_drafts \(/.test(s)
          || /^ALTER TABLE mathis_made_drafts\s+ADD COLUMN IF NOT EXISTS card_notes JSONB$/.test(s)
          || /^ALTER TABLE mathis_usage\s+ADD COLUMN IF NOT EXISTS made_drafts INTEGER NOT NULL DEFAULT 0$/.test(s)), mine.map(s => s.slice(0, 60)));
      ok('…splitter-safe: no CHECK, DO block, $$, DROP, function, trigger or comment inside a statement',
        mine.every(s => !/\bCHECK\b|\$\$|^\s*DO\b|\bDROP\b|\bFUNCTION\b|\bTRIGGER\b|--/i.test(s)));
      const drafts = mine.find(s => /^CREATE TABLE IF NOT EXISTS mathis_made_drafts \(/.test(s)) || '';
      ok('…a draft cascades from its company, its maker and its conversation; one per (company, maker, turn)',
        /company_code\s+TEXT\s+NOT NULL REFERENCES companies\(code\) ON DELETE CASCADE/.test(drafts)
          && /owner_id\s+INTEGER\s+NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/.test(drafts)
          && /thread_id\s+BIGINT\s+NOT NULL REFERENCES mathis_threads\(id\) ON DELETE CASCADE/.test(drafts)
          && mine.some(s => /^CREATE UNIQUE INDEX IF NOT EXISTS mathis_made_drafts_turn_idx\s+ON mathis_made_drafts \(company_code, owner_id, turn_id\)$/.test(s)), drafts.slice(0, 400));
      ok('…after the tables it references', all.indexOf(drafts) > all.findIndex(s => /^CREATE TABLE IF NOT EXISTS mathis_threads \(/.test(s))
        && all.indexOf(drafts) > all.findIndex(s => /^CREATE TABLE IF NOT EXISTS mathis_usage \(/.test(s)));
      let error = null;
      for (let pass = 1; pass <= 2 && !error; pass++) {
        for (const s of all) { try { await q(s); } catch (e) { error = `pass ${pass}: ${e.message} in ${s.slice(0, 80)}`; break; } }
      }
      ok('auth-schema.sql then neon-schema.sql apply twice more, cleanly', !error, error);
      // Over the tables as the first push creates them: dropped, made from the
      // block alone, then the whole schema again.
      await q('DROP TABLE IF EXISTS mathis_made_draft_text, mathis_made_draft_parts, mathis_made_drafts');
      for (const s of mine.filter(s => /^CREATE/.test(s))) await q(s);
      let error2 = null;
      for (const s of all) { try { await q(s); } catch (e) { error2 = `${e.message} in ${s.slice(0, 80)}`; break; } }
      ok('…and over the tables the first push created', !error2, error2);
      ok('…which then have the card\'s lines', (await q("SELECT 1 FROM information_schema.columns WHERE table_name = 'mathis_made_drafts' AND column_name = 'card_notes'")).length === 1);
    });

    await cleanUp();
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Make Test Co', '{turf,trucking}'), ($2, 'Make Other Co', '{turf,trucking}')", [CO, CO2]);
    for (const [username, p] of Object.entries(PEOPLE)) {
      IDS[username] = Number((await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, FALSE) RETURNING id`, [username, p.co, p.role, JSON.stringify(p.roles)]))[0].id);
      TOKENS[username] = jwt.sign({ userId: IDS[username], username, name: username, companyCode: p.co, role: p.role,
        divisionRoles: p.roles, isPlatformAdmin: false }, process.env.JWT_SECRET);
    }
    await q("INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb), ($3, $4::jsonb)",
      [`${CO}:fct_intercompany_billing_entries`, JSON.stringify(IC_ENTRIES(1234)), `${CO2}:fct_intercompany_billing_entries`, JSON.stringify(IC_ENTRIES(9876))]);
    await q("INSERT INTO company_branding (company_code, division, display_name, logo_mime, logo_base64, phone) VALUES ($1, '', 'Sample Turf Co.', 'image/png', $2, '555-0100'), ($3, '', 'Other Sample Co.', NULL, NULL, '555-0199')",
      [CO, PNG_2x2, CO2]);

    // ── Made, read back, only by its maker ─────────────────────────────────
    section('A draft: made at the maker\'s level, opened only by its maker');
    let T, made;
    await part('made and read', async () => {
      T = await mkThread('mk-owner');
      const r = await make('mk-owner', T, 'turn-aaaa-0001');
      made = r.out;
      ok('make_document made a draft (Trucking level 3)', made && made.draft && Number.isSafeInteger(made.draft.id), J(made && (made.error || made)));
      const row = (await q('SELECT * FROM mathis_made_drafts WHERE id = $1', [made.draft.id]))[0] || {};
      ok('its row: maker, company, conversation, turn, Excel, 24 hours, made_from_tier set, keys tracked',
        Number(row.owner_id) === IDS['mk-owner'] && row.company_code === CO && Number(row.thread_id) === T && row.turn_id === 'turn-aaaa-0001'
          && row.format === 'xlsx' && row.made_from_tier === 'full' && row.keys_tracked === true
          && Math.abs(new Date(row.expires_at) - Date.now() - 24 * 3600e3) < 120e3, J(row));
      ok('…its keys are the turn\'s (the query\'s q: key with its fields), never a marker',
        Array.isArray(row.made_keys) && row.made_keys.some(k => /^q:intercompany_billing:intercompany:/.test(k.key) && k.detail && Array.isArray(k.detail.fields)
          && k.detail.fields.includes('customer_total')) && !row.made_keys.some(k => /^(inhref|ver):/.test(k.key)), J(row.made_keys));
      ok('…and the access mark', row.access_mark === share.accessMark(await authzOf('mk-owner')));
      const got = await bytesOf('mk-owner', made.draft.id);
      ok('its maker reads its card and every part; the bytes are the ones stored (sha256)',
        got.buf && crypto.createHash('sha256').update(got.buf).digest('hex') === row.sha256 && got.meta.body.draft.filename === 'Intercompany entries.xlsx', J(got.meta && got.meta.body));
      const text = got.buf ? (await extractText(got.buf, { kind: 'xlsx', filename: 'x.xlsx' })).pages.map(p => p.text).join('\n') : '';
      ok('the file: this company\'s branding name, never the other company\'s; the held entry printed as held',
        text.includes('Sample Turf Co.') && !text.includes('Other Sample Co.') && text.includes('Not shown at your level'), text.slice(0, 400));
      const raw = got.buf ? got.buf.toString('latin1') : '';
      ok('…neither the planted 1234 nor the other company\'s 9876, nor "Test Driver A", is in the bytes',
        raw && !/1,?234/.test(raw) && !/9,?876/.test(raw) && !raw.includes('Test Driver A'));
      ok('the card\'s counts equal the file: 2 rows, 3 held, 0 unknown', made.draft.rows === 2 && made.draft.held === 3 && made.draft.unknown === 0, J(made.draft));
      ok('reading the draft back gives the same card lines (made from what)', got.meta && got.meta.body.draft.madeFrom === made.draft.madeFrom
        && /^Made from Intercompany/.test(made.draft.madeFrom || ''), J([got.meta && got.meta.body.draft.madeFrom, made.draft.madeFrom]));

      const nope = { error: 'No such draft.' };
      const other = await getDraft('mk-other', made.draft.id);
      const far = await getDraft('mk-far', made.draft.id);
      const missing = await getDraft('mk-owner', made.draft.id + 100000);
      const junk = await getDraft('mk-owner', 'abc');
      const past = await getDraft('mk-owner', made.draft.id, 9);
      for (const [name, r] of [['another login of the same company', other], ['another company\'s login', far], ['an id that is not there', missing],
        ['an id that is not a number', junk], ['a part past the end', past]]) {
        ok(`${name}: one 404, "No such draft."`, r.statusCode === 404 && J(r.body) === J(nope), `${r.statusCode} ${J(r.body)}`);
      }
      const otherPart = await getDraft('mk-other', made.draft.id, 0);
      ok('…and no part for the other login either', otherPart.statusCode === 404 && !otherPart.body.data);
      // Break: a read that drops owner_id.
      const noOwner = variant('d.owner_id = ${authz.userId} AND d.id = ${id}', 'd.id = ${id}');
      const broken = await quiet(async () => noOwner.readDraft(sql, await authzOf('mk-other'), made.draft.id, 0));
      ok('break: a read without owner_id hands the other login the bytes (caught)', broken.status === 200 && Boolean(broken.body.data), J(broken.status));
    });

    await part('expired', async () => {
      const r = await make('mk-owner', T, 'turn-aaaa-0002');
      await q("UPDATE mathis_made_drafts SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [r.out.draft.id]);
      const got = await getDraft('mk-owner', r.out.draft.id);
      ok('an expired draft: one 404 to its maker too', got.statusCode === 404 && J(got.body) === J({ error: 'No such draft.' }), J(got.body));
    });

    // ── Access now ─────────────────────────────────────────────────────────
    section('Its maker\'s access now must cover what it was made from');
    await part('access', async () => {
      const id = made.draft.id;
      await setRoles('mk-owner', { trucking: 'level1', turf: 'level3' });
      const dropped = await getDraft('mk-owner', id, 0);
      ok('Trucking dropped to level 1: one 404 and no bytes', dropped.statusCode === 404 && !dropped.body.data, J(dropped.body));
      // Break: a read that skips the judgement.
      const noJudge = variant('  if (!ok) return none;\n  const count', '  const count');
      const broken = await quiet(async () => noJudge.readDraft(sql, await authzOf('mk-owner'), id, 0));
      ok('break: a read that skips the judgement sends the bytes to the dropped login (caught)', broken.status === 200 && Boolean(broken.body.data));
      await setRoles('mk-owner', { turf: 'level3' });
      const removed = await getDraft('mk-owner', id, 0);
      ok('Trucking removed: one 404 and no bytes', removed.statusCode === 404 && !removed.body.data, J(removed.body));
      await setRoles('mk-owner', { timesheet: 'level1' });
      const noLib = await getDraft('mk-owner', id, 0);
      ok('no library any more: refused, no bytes', (noLib.statusCode === 403 || noLib.statusCode === 404) && !noLib.body.data, `${noLib.statusCode} ${J(noLib.body)}`);
      await setRoles('mk-owner', PEOPLE['mk-owner'].roles);
      const back = await getDraft('mk-owner', id, 0);
      ok('access back as it was: read again', back.statusCode === 200 && Boolean(back.body.data), J(back.statusCode));
      // A judgement that cannot be made: 503, no bytes.
      const keep = share.ownerMeetsKeys;
      share.ownerMeetsKeys = async () => { throw new Error('stub: library check down'); };
      const down = await quiet(async () => dm.readDraft(sql, await authzOf('mk-owner'), id, 0));
      share.ownerMeetsKeys = keep;
      ok('a judgement that cannot be made: 503 "The file could not be checked just now. Try again." and no bytes',
        down.status === 503 && down.body.error === 'The file could not be checked just now. Try again.' && !down.body.data, J(down));
      // Parts not all there.
      await q('UPDATE mathis_made_drafts SET part_count = part_count + 1 WHERE id = $1', [id]);
      const partial = await getDraft('mk-owner', id);
      ok('a draft whose parts are not all there: one 404', partial.statusCode === 404, J(partial.body));
      await q('UPDATE mathis_made_drafts SET part_count = part_count - 1 WHERE id = $1', [id]);
    });

    await part('preview', async () => {
      process.env.VERCEL_ENV = 'preview';
      const r = await make('mk-owner', T, 'turn-aaaa-0003');
      delete process.env.VERCEL_ENV;
      const row = (await q('SELECT made_keys, keys_tracked, made_from_tier, access_mark FROM mathis_made_drafts WHERE id = $1', [r.out.draft.id]))[0] || {};
      ok('made on a preview: keys only the maker\'s, keys_tracked false, made_from_tier still set',
        J(row.made_keys) === J([{ key: `only:${IDS['mk-owner']}` }]) && row.keys_tracked === false && row.made_from_tier === 'full', J(row));
      ok('…read by its maker while the access mark is the same', (await getDraft('mk-owner', r.out.draft.id, 0)).statusCode === 200);
      await setRoles('mk-owner', { trucking: 'level3', turf: 'level2' });
      ok('…and not once it differs (even a change elsewhere)', (await getDraft('mk-owner', r.out.draft.id, 0)).statusCode === 404);
      await setRoles('mk-owner', PEOPLE['mk-owner'].roles);
    });

    await part('untracked', async () => {
      // An earlier answer replayed with no keys: what the file holds is more
      // than its keys say, so its read needs both, keys met and the same mark.
      const r = await make('mk-owner', T, 'turn-aaaa-0004', SHEET, { replayedAnswerIds: [987654321] });
      const row = (await q('SELECT made_keys, keys_tracked FROM mathis_made_drafts WHERE id = $1', [r.out.draft && r.out.draft.id]))[0] || {};
      ok('made from an answer replayed with no keys: keys_tracked false, the query\'s keys and the maker\'s kept',
        row.keys_tracked === false && (row.made_keys || []).some(k => /^q:intercompany_billing:/.test(k.key))
          && (row.made_keys || []).some(k => k.key === `only:${IDS['mk-owner']}`), J(row));
      ok('…read by its maker while both hold', (await getDraft('mk-owner', r.out.draft.id, 0)).statusCode === 200);
      await setRoles('mk-owner', { trucking: 'level3', turf: 'level2' });
      ok('…not once the access mark differs, though its keys are still met', (await getDraft('mk-owner', r.out.draft.id, 0)).statusCode === 404);
      await setRoles('mk-owner', PEOPLE['mk-owner'].roles);
      const keep = share.ownerMeetsKeys;
      share.ownerMeetsKeys = async () => false;
      const unmet = await quiet(async () => dm.readDraft(sql, await authzOf('mk-owner'), r.out.draft.id, 0));
      share.ownerMeetsKeys = keep;
      ok('…nor once its keys are not met, with the mark unchanged', unmet.status === 404 && !unmet.body.data, J(unmet.status));
    });

    await part('retried', async () => {
      // The same turn sent again: its draft only in its own conversation and
      // only while the maker's access still covers it.
      const first = await make('mk-owner', T, 'turn-aaaa-0005');
      const again = await make('mk-owner', T, 'turn-aaaa-0005');
      ok('the same turn again: the same card, with its lines (made from what)', again.out.draft && again.out.draft.id === first.out.draft.id
        && again.out.draft.madeFrom === first.out.draft.madeFrom && again.out.draft.ownerOnly === first.out.draft.ownerOnly && Boolean(first.out.draft.madeFrom),
      J([first.out.draft, again.out.draft]));
      const T9 = await mkThread('mk-owner');
      const elsewhere = await make('mk-owner', T9, 'turn-aaaa-0005');
      ok('the same turn id from another conversation: "a file was already made", no card, no title',
        elsewhere.out.error === dm.MSG.onePerTurn && !elsewhere.out.draft && !J(elsewhere.out).includes('Intercompany entries'), J(elsewhere.out));
      await setRoles('mk-owner', { trucking: 'level1', turf: 'level3' });
      const lowered = await make('mk-owner', T, 'turn-aaaa-0005');
      await setRoles('mk-owner', PEOPLE['mk-owner'].roles);
      ok('…and once the maker\'s access no longer covers it: the same words, no card', lowered.out.error === dm.MSG.onePerTurn && !lowered.out.draft, J(lowered.out));
      const keep = share.ownerMeetsKeys;
      share.ownerMeetsKeys = async () => { throw new Error('stub: check down'); };
      const down = await make('mk-owner', T, 'turn-aaaa-0005');
      share.ownerMeetsKeys = keep;
      ok('…a judgement that cannot be made: "could not be checked", no card', down.out.error === dm.MSG.checkFail && !down.out.draft, J(down.out));
      // A second make in the same request: refused, never a second card.
      const c = await turnFor('mk-owner', T, 'turn-aaaa-0006', [IC_QUERY]);
      const one = await quiet(() => dm.run(c, SHEET));
      const two = await quiet(() => dm.run(c, Object.assign({}, SHEET, { format: 'csv' })));
      ok('a second make in one request: "a file was already made"', one.draft && two.error === dm.MSG.onePerTurn && !two.draft, J(two));
    });

    await part('csv', async () => {
      // A CSV's text is what the CSV holds: no letterhead, title or totals.
      const c = await turnFor('mk-owner', T, 'turn-aaaa-0007', [{ dataset: 'intercompany_billing', filters: [{ field: 'from_division', op: 'eq', value: 'Dust Control' }],
        group_by: ['customer'], metrics: [{ fn: 'count_distinct', field: 'driver' }, { fn: 'sum', field: 'customer_total' }] }]);
      const out = await quiet(() => dm.run(c, { format: 'csv', title: 'Dust charges', kind: 'report', blocks: [{ type: 'table', handle: 'q1' }] }));
      const text = (await q('SELECT text FROM mathis_made_draft_text WHERE draft_id = $1 ORDER BY chunk_no', [out.draft && out.draft.id])).map(r => r.text).join('');
      const got = out.draft ? await bytesOf('mk-owner', out.draft.id) : {};
      const csvText = got.buf ? got.buf.toString('utf8') : '';
      ok('a CSV draft\'s stored text holds only what the CSV does: no letterhead, title or totals row',
        text && !text.includes('Sample Turf Co.') && !text.includes('Dust charges') && !/(^|\n)Total\b/.test(text) && text.includes('Test Customer Two')
          && !csvText.includes('Sample Turf Co.'), J(text));
      ok('…and its card counts only the CSV\'s own cells: 1 row, 2 held (the totals row is not in a CSV)',
        out.draft && out.draft.rows === 1 && out.draft.held === 2, J(out.draft));
    });

    // ── The limits ─────────────────────────────────────────────────────────
    section('The limits: 50 a day, 25 MB live, the same turn once');
    await part('limits', async () => {
      const T2 = await mkThread('mk-other');
      const before = await usageOf('mk-other');
      const a = await make('mk-other', T2, 'turn-bbbb-0001');
      const b = await make('mk-other', T2, 'turn-bbbb-0001');
      ok('the same turn sent twice: the same draft, counted once', a.out.draft && b.out.draft && a.out.draft.id === b.out.draft.id
        && (await usageOf('mk-other')) === before + 1, J([a.out.draft && a.out.draft.id, b.out.draft && b.out.draft.id, await usageOf('mk-other')]));
      await q('UPDATE mathis_usage SET made_drafts = 50 WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['mk-other']]);
      const c51 = await make('mk-other', T2, 'turn-bbbb-0002');
      ok('the 51st draft of the day: refused in the owner\'s words, nothing stored',
        c51.out.error === 'You have made 50 files today. Ask again tomorrow, or save the ones you need.' && !c51.out.draft
          && !(await q('SELECT 1 FROM mathis_made_drafts WHERE turn_id = $1', ['turn-bbbb-0002'])).length, J(c51.out));
      await q('UPDATE mathis_usage SET made_drafts = 49 WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['mk-other']]);
      const [x, y] = await Promise.all([make('mk-other', T2, 'turn-bbbb-0003'), make('mk-other', T2, 'turn-bbbb-0004')]);
      const drafts = [x, y].filter(r => r.out.draft).length, refused = [x, y].filter(r => r.out.error === dm.MSG.today).length;
      ok('two makes at once at 49 drafts: one draft and one refusal', drafts === 1 && refused === 1 && (await usageOf('mk-other')) === 50,
        J([x.out.error || x.out.draft.id, y.out.error || y.out.draft.id, await usageOf('mk-other')]));
      await q('UPDATE mathis_usage SET made_drafts = 0 WHERE company_code = $1 AND user_id = $2 AND day = CURRENT_DATE', [CO, IDS['mk-other']]);
      const live = Number((await q('SELECT COALESCE(SUM(size_bytes), 0) AS n FROM mathis_made_drafts WHERE owner_id = $1 AND expires_at > NOW()', [IDS['mk-other']]))[0].n);
      const fileSize = a.out.draft.size;
      // Live bytes up to just short of room for one more file.
      await plantDraft('mk-other', T2, { size: 25 * MB - live - Math.floor(fileSize * 1.5) });
      const [m1, m2] = await Promise.all([make('mk-other', T2, 'turn-bbbb-0005'), make('mk-other', T2, 'turn-bbbb-0006')]);
      ok('two makes at once just under 25 MB live: one draft and one refusal in the owner\'s words',
        [m1, m2].filter(r => r.out.draft).length === 1
          && [m1, m2].filter(r => r.out.error === 'Your unsaved files come to 25 MB. Save or wait for older ones to clear (24 hours), then ask again.').length === 1,
        J([m1.out.error || m1.out.draft.id, m2.out.error || m2.out.draft.id]));
      const m3 = await make('mk-other', T2, 'turn-bbbb-0007');
      ok('…and the next one past 25 MB is refused too', m3.out.error === dm.MSG.live, J(m3.out));
      await q('DELETE FROM mathis_made_drafts WHERE owner_id = $1', [IDS['mk-other']]);
      // Expired drafts are not live, however big.
      await plantDraft('mk-other', T2, { size: 30 * MB, expires: new Date(Date.now() - 60e3) });
      const m4 = await make('mk-other', T2, 'turn-bbbb-0008');
      ok('an expired 30 MB draft does not count toward the 25 MB', Boolean(m4.out.draft), J(m4.out));
      await q('DELETE FROM mathis_made_drafts WHERE owner_id = $1', [IDS['mk-other']]);
      // No library: nothing made.
      await setRoles('mk-other', { timesheet: 'level1' });
      const noLib = await make('mk-other', T2, 'turn-bbbb-0009');
      await setRoles('mk-other', PEOPLE['mk-other'].roles);
      ok('a login with no document library: refused, nothing stored', noLib.out.error === dm.MSG.noLibrary
        && !(await q('SELECT 1 FROM mathis_made_drafts WHERE turn_id = $1', ['turn-bbbb-0009'])).length, J(noLib.out));
    });

    // ── The sweep and the cascade ──────────────────────────────────────────
    section('The sweep: expired drafts out with their parts and text, in batches, inside its time');
    await part('sweep', async () => {
      const T3 = await mkThread('mk-far', CO2);
      const past = new Date(Date.now() - 3600e3);
      const ids = [];
      for (let i = 0; i < 230; i++) ids.push(await plantDraft('mk-far', T3, { size: 1000, expires: past }));
      const keep = await plantDraft('mk-far', T3, { size: 1000 });
      // Time guard: a clock that jumps past the stop after the first batch.
      let calls = 0;
      const jumpy = () => (calls++ < 2 ? 1000 : 10 ** 13);
      const first = await dm.sweepDrafts(sql, { now: jumpy });
      ok('the time guard: one batch of 100, then it stops and says there is more',
        first.draftsPurged >= 100 && first.draftsPurged % 100 === 0 && first.draftsPurged < 230 && first.more === true
          && first.bytesPurged >= first.draftsPurged * 1000, J(first));
      const rest = await dm.sweepDrafts(sql, {});
      const left = Number((await q('SELECT count(*)::int AS n FROM mathis_made_drafts WHERE id = ANY($1::bigint[])', [ids]))[0].n);
      ok('the rest in batches of 100 until none are left; the counts add up', left === 0 && first.draftsPurged + rest.draftsPurged >= 230 && rest.more === false, J([first, rest, left]));
      const orphans = await q('SELECT count(*)::int AS n FROM mathis_made_draft_parts WHERE draft_id = ANY($1::bigint[]) UNION ALL SELECT count(*)::int FROM mathis_made_draft_text WHERE draft_id = ANY($1::bigint[])', [ids]);
      ok('…their parts and text went with them', orphans.every(r => r.n === 0), J(orphans));
      ok('…and an unexpired draft stays', (await q('SELECT 1 FROM mathis_made_drafts WHERE id = $1', [keep])).length === 1);
      await q('DELETE FROM mathis_threads WHERE id = $1', [T3]);
      ok('deleting the conversation takes its drafts and their parts', !(await q('SELECT 1 FROM mathis_made_drafts WHERE id = $1', [keep])).length
        && !(await q('SELECT 1 FROM mathis_made_draft_parts WHERE draft_id = $1', [keep])).length);
      const cron = require(root('api/cron/mathis-actions-sweep.js'));
      const src = fs.readFileSync(root('api/cron/mathis-actions-sweep.js'), 'utf8');
      ok('the cron runs the draft sweep last, loaded inside its own try, and never lets it break the answer',
        /try \{\s*const \{ sweepDrafts \} = require\('\.\.\/lib\/doc-make'\);/.test(src)
          && src.indexOf('sweepDrafts(sql') > src.indexOf('sweepDailyReceipts(sql') && src.indexOf('sweepDrafts(sql') > src.indexOf('dailySweep')
          && /\.\.\.receipts, \.\.\.drafts \}\);/.test(src) && typeof cron === 'function');
    });
  } catch (e) {
    ok('the run finished', false, e && e.stack);
  } finally {
    await cleanUp().catch(e => console.log('cleanup failed:', e.message));
    await pool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
