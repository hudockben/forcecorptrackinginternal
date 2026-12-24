#!/usr/bin/env node
'use strict';
/**
 * Mathis makes a document (C), through the chat (api/ai/mathis.js) with a
 * scripted model and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-mathis-make-turn.js
 *      The database must exist with auth-schema.sql and neon-schema.sql
 *      loaded. It makes and removes its own company (MAKETEST) and refuses a
 *      database whose name lacks "test". No model is called: a scripted
 *      stand-in answers. The PDF renderer is a stand-in here (the page it is
 *      given is what is checked); scripts/test-doc-make-pdf-browser.js
 *      renders with Chromium.
 *
 * What it holds the turn to:
 *   - make_document is offered only to a console that claims 'make', in the
 *     user's own conversation, on a request with a turn id, to a login with
 *     a library; the model gets one line back, never an error, and no gap is
 *     noted; the JSON body carries `made` (only on a turn that made one) and
 *     the event stream a `made` event;
 *   - the model's copy of a query_data result is the same byte for byte
 *     whether or not the console claims 'make';
 *   - every format, three fixtures: a figure the level does not show
 *     (planted 1,234.00 and "Test Driver A") is never in the bytes: Trucking
 *     level 1's refused question leaves no table; Trucking level 3 sees its
 *     own entries' figures and "Not shown at your level" on the one sent
 *     from Dust Control; Dust Control level 2's invoice total on a line
 *     billed through Intercompany is held, level 3's is printed;
 *   - Turf level 3 with Paving level 2: Turf's rows only and the "Not
 *     included: Paving — …" line;
 *   - the made keys: the query's own keys with their fields, at its tier (a
 *     column added changes the fields, not the tier), a Dust Control level 3
 *     key that a level 1 reader does not meet, an earlier answer's keys when
 *     it is replayed (never the inhref marker), an attached library
 *     document's doc: key, an action card's only:<owner>, and only:<owner>
 *     with "Made from your words only" for a file of words alone;
 *   - plan turns: a plan tool this turn, `lib` on a message too old to be
 *     replayed, a replayed answer with no keys, a document whose kind cannot
 *     be read: every money cell "[price left out]";
 *   - the card's counts are the file's;
 *   - the gate: make words on a console that claims 'make' do not open the
 *     purchase-order tools; on any other console they still do.
 *
 * Each guard names a deliberate break (a maker reading at full, copying the
 * inhref markers, lowering a key) and shows the check catches it.
 *
 * Fixtures are invented (MAKETEST, logins mk-*, "Job 1001 Maple Park
 * Fields", "Job 2002 Cedar Lot", "Test Driver A", "Sample Turf Co.").
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_make_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mathis-make-turn-secret';
process.env.DATABASE_URL = 'postgresql://stub:stub@stub.invalid/neondb';
// The stand-in model below ignores it; nothing reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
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
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `tu_${callIndex}_${i}`, name: t.name } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input || {}) } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || ((turn.tools || []).length ? 'tool_use' : 'end_turn') } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: (body) => {
      sent.push(JSON.parse(JSON.stringify(body)));
      const turn = script ? script(body, callIndex) : { text: 'ok' };
      const gen = eventsFor(turn);
      callIndex++;
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt = require('jsonwebtoken');
let dm = null, dmError = null;
try { dm = require(root('api/lib/doc-make.js')); } catch (e) { dmError = e; }
const share = require(root('api/lib/mathis-share.js'));
const auth = require(root('api/lib/auth.js'));
const mctx = require(root('api/lib/mathis-context.js'));
const askHandler = require(root('api/ai/mathis.js'));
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
async function quiet(fn) {
  console.error = () => {};
  try { return await fn(); } finally { console.error = REAL_ERROR; }
}
async function part(name, fn) {
  try { await fn(); } catch (e) { ok(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 5).join(' | ') : String(e)); }
}

const CO = 'MAKETEST';
const IDS = {}, TOKENS = {};
const PEOPLE = {
  'mk-trk3':    { roles: { trucking: 'level3' }, role: 'level3' },
  'mk-trk1':    { roles: { trucking: 'level1' }, role: 'level1' },
  'mk-dust2':   { roles: { dust: 'level2' }, role: 'level2' },
  'mk-dust3':   { roles: { dust: 'level3' }, role: 'level3' },
  'mk-dust1':   { roles: { dust: 'level1' }, role: 'level1' },
  'mk-turfpav': { roles: { turf: 'level3', paving: 'level2' }, role: 'level3' },
  'mk-full':    { roles: { trucking: 'level3', intercompany: 'level3', dust: 'level3' }, role: 'level3' },
  'mk-field':   { roles: { timesheet: 'level1' }, role: 'level1' },
};
let turnSeq = 0;
const newTurnId = () => `mkturn-${Date.now().toString(36)}-${++turnSeq}`;

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, flushHeaders() {},
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function ask(as, body, { sse = false } = {}) {
  const res = fakeRes();
  const headers = { authorization: 'Bearer ' + TOKENS[as], 'x-fct-page-rev': '99' };
  if (sse) headers.accept = 'text/event-stream';
  const req = { method: 'POST', query: {}, body, headers };
  callIndex = 0;
  sent.length = 0;
  await quiet(() => askHandler(req, res));
  return res;
}
async function getDraft(as, id, part) {
  const res = fakeRes();
  const query = { draft: String(id) };
  if (part != null) query.part = String(part);
  await quiet(() => libraryHandler({ method: 'GET', query, headers: { authorization: 'Bearer ' + TOKENS[as] } }, res));
  return res;
}
async function bytesOf(as, id) {
  const meta = await getDraft(as, id);
  if (meta.statusCode !== 200) return null;
  const parts = [];
  for (let k = 0; k < meta.body.draft.partCount; k++) parts.push(Buffer.from((await getDraft(as, id, k)).body.data, 'base64'));
  return Buffer.concat(parts);
}
async function authzOf(as) {
  const r = await auth.authenticate({ headers: { authorization: 'Bearer ' + TOKENS[as] } });
  return r.payload ? mctx.authzFrom(r.payload) : null;
}
/** The tool results the model was sent in a call, by tool name. */
function resultsIn(body) {
  const msgs = body.messages || [];
  const last = msgs[msgs.length - 1];
  const prev = msgs[msgs.length - 2];
  if (!last || last.role !== 'user' || !Array.isArray(last.content) || !prev || !Array.isArray(prev.content)) return [];
  const names = new Map(prev.content.filter(b => b.type === 'tool_use').map(b => [b.id, b.name]));
  return last.content.filter(b => b.type === 'tool_result').map(b => ({ name: names.get(b.tool_use_id), content: b.content, is_error: b.is_error }));
}
const allResults = () => sent.flatMap(resultsIn);
const toolNames = i => ((sent[i] || {}).tools || []).map(t => t.name);
/** The turn: a query_data call, then make_document, then a line of text. */
function makeScript(queryInputs, makeInput) {
  const steps = [];
  for (const input of [].concat(queryInputs || [])) steps.push({ tools: [{ name: 'query_data', input }] });
  if (makeInput) steps.push({ tools: [{ name: 'make_document', input: makeInput }] });
  steps.push({ text: 'Here it is.' });
  script = (body, i) => steps[i] || { text: 'Done.' };
}
const MAKE = ['query', 'library', 'make'];
const madeRow = id => q('SELECT * FROM mathis_made_drafts WHERE id = $1', [id]).then(r => r[0] || null);
async function textOf(buf, format) {
  if (format === 'csv') return buf.toString('utf8');
  if (format === 'pdf') return buf.toString('utf8');   // the stand-in renderer's "PDF" is the page itself
  const r = await extractText(buf, { kind: format, filename: `x.${format}` });
  return r.pages.map(p => p.text).join('\n');
}
/** Whether any of the planted figures is in a file's bytes. */
const leaks = buf => {
  const raw = buf.toString('latin1') + buf.toString('utf8');
  return /1,?234/.test(raw) || raw.includes('Test Driver A');
};

async function cleanUp() {
  await q('DELETE FROM mathis_made_drafts WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]).catch(() => {});
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM dust_control_entries WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM company_branding WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

const IC_ENTRIES = [
  { id: 'i1', source: 'trucking', source_id: 'tr-1', company_name: 'Test Company One', customer: 'Test Customer One',
    actual_date: '2026-12-02', total_hours: 10, total: 1500, haul_fee: 150, driver: 'Test Driver B' },
  { id: 'i2', source: 'dust', source_id: 'dc-9', company_name: 'Test Company Two', customer: 'Test Customer Two',
    actual_date: '2026-12-03', total_hours: 4, total: 1234, v1_total: 400, gallons_ub: 50, driver: 'Test Driver A', haul_fee: 77 },
];
const IC_QUERY = { dataset: 'intercompany_billing', columns: ['date', 'source', 'customer_total', 'driver', 'haul_fee'] };
const DUST_QUERY = { dataset: 'dust_billing', columns: ['date', 'customer', 'invoice_total'] };
const sheet = (format, title = 'Intercompany entries', extra = {}) => Object.assign({ format, title, kind: 'report', blocks: [{ type: 'table', handle: 'q1' }] }, extra);

(async () => {
  if (!dm) {
    ok('api/lib/doc-make.js loads', false, dmError && dmError.message.split('\n')[0]);
    for (const n of ['make_document is offered by the rules', 'the model gets one line', 'nothing held is in a file', 'the made keys', 'plan turns']) ok(n, false, 'missing');
    console.log(`\n${passed} passed, ${failed} failed`);
    await pool.end();
    process.exit(1);
  }
  // The renderer's stand-in: the page it was given, as the "PDF".
  const RENDERED = [];
  dm._deps.render = async (html) => { RENDERED.push(html); return { ok: true, buffer: Buffer.from(html, 'utf8'), pageCount: 1 }; };
  try {
    await cleanUp();
    await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Make Test Co', '{turf,paving,trucking,dust,intercompany,timesheet}')", [CO]);
    for (const [username, p] of Object.entries(PEOPLE)) {
      IDS[username] = Number((await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
        VALUES ($1, $2, 'x', $3, $4, FALSE) RETURNING id`, [username, CO, p.role, JSON.stringify(p.roles)]))[0].id);
      TOKENS[username] = jwt.sign({ userId: IDS[username], username, name: username, companyCode: CO, role: p.role,
        divisionRoles: p.roles, isPlatformAdmin: false }, process.env.JWT_SECRET);
    }
    const blobs = {
      fct_intercompany_billing_entries: IC_ENTRIES,
      fct_intercompany_companies: [{ name: 'Test Company One', divisions: ['dust'] }],
      fct_projects: [{ id: 't1', name: 'Job 1001 Maple Park Fields', job_number: '1001', status: 'Active', contract_amount: 100000 }],
      fct_paving_projects: [{ id: 'p1', name: 'Job 2002 Cedar Lot', job_number: '2002', status: 'Active', contract_amount: 50000 }],
    };
    for (const [k, v] of Object.entries(blobs)) await q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
    await q(`INSERT INTO dust_control_entries (id, company_code, date, start_time, end_time, company, location, state, v1_rate, gallons_ub, inv_number)
      VALUES ('mk-d1', $1, '2026-12-05', '08:00', '10:00', 'Test Company One', 'Pad 1', 'PA', 617, 0, 'INV-100'),
             ('mk-d2', $1, '2026-12-06', '08:00', '10:00', 'Test Customer Two', 'Pad 2', 'PA', 100, 0, 'INV-200')`, [CO]);
    await q("INSERT INTO company_branding (company_code, division, display_name) VALUES ($1, '', 'Sample Turf Co.')", [CO]);

    // ── 1. Offering ─────────────────────────────────────────────────────────
    section('1. make_document is offered only by the rules');
    await part('offering', async () => {
      script = () => ({ text: 'ok' });
      await ask('mk-trk3', { message: 'make a spreadsheet of the intercompany entries', division: 'all', renders: MAKE, turnId: newTurnId() });
      ok('a console that claims \'make\', the user\'s own conversation, a turn id, a library: offered', toolNames(0).includes('make_document'), toolNames(0).join(','));
      await ask('mk-trk3', { message: 'make a spreadsheet of the intercompany entries', division: 'all', renders: ['query', 'library'], turnId: newTurnId() });
      ok('a console that does not claim \'make\': not offered', sent.length > 0 && !toolNames(0).includes('make_document'));
      await ask('mk-trk3', { message: 'make a spreadsheet of the intercompany entries', division: 'all', renders: MAKE });
      ok('no turn id: not offered', sent.length > 0 && !toolNames(0).includes('make_document'));
      await ask('mk-field', { message: 'make a spreadsheet of my hours', renders: MAKE, turnId: newTurnId() });
      ok('a login with no library: not offered', !sent.some(b => (b.tools || []).some(t => t.name === 'make_document')));
    });

    // ── 2. A made draft through the chat ────────────────────────────────────
    section('2. A draft through the chat: one line to the model, the card to the console');
    let firstThread = null, firstDraft = null;
    await part('the turn', async () => {
      const gapsBefore = Number((await q('SELECT count(*)::int AS n FROM mathis_gaps WHERE company_code = $1', [CO]))[0].n);
      makeScript(IC_QUERY, sheet('xlsx'));
      const res = await ask('mk-trk3', { message: 'make a spreadsheet of the intercompany entries', division: 'all', renders: MAKE, turnId: newTurnId() });
      const made = res.body && res.body.made;
      firstThread = res.body && res.body.threadId;
      firstDraft = made && made[0];
      const r = allResults().find(x => x.name === 'make_document');
      ok('the model gets one line: "Draft made: Intercompany entries, Excel, 2 rows."', r && r.content === 'Draft made: Intercompany entries, Excel, 2 rows.', J(r));
      ok('…not an error', r && !r.is_error);
      ok('no gap is noted', Number((await q('SELECT count(*)::int AS n FROM mathis_gaps WHERE company_code = $1', [CO]))[0].n) === gapsBefore);
      ok('the JSON body carries `made`: the draft\'s card', Array.isArray(made) && made.length === 1 && made[0].title === 'Intercompany entries'
        && made[0].format === 'xlsx' && Number.isSafeInteger(made[0].id) && made[0].rows === 2 && made[0].held === 3, J(res.body && res.body.made));
      const row = firstDraft && await madeRow(firstDraft.id);
      const buf = firstDraft && await bytesOf('mk-trk3', firstDraft.id);
      const txt = buf ? await textOf(buf, 'xlsx') : '';
      ok('the counts on the card are the file\'s: 2 rows, 3 "Not shown at your level"', row && txt.split('\n').filter(l => /^\d{4}-\d{2}-\d{2} \|/.test(l)).length === 2
        && (txt.match(/Not shown at your level/g) || []).length === 3, txt);
      ok('the file never holds the figures Trucking level 3 does not see', buf && !leaks(buf));
      const ans = await q("SELECT s.source_key FROM mathis_turn_sources s JOIN mathis_messages m ON m.id = s.message_id WHERE m.thread_id = $1 AND m.role = 'assistant'", [firstThread]);
      ok('the answer\'s keys include the draft\'s (make_document declares them)', ans.some(k => /^q:intercompany_billing:/.test(k.source_key)), J(ans));
      makeScript(IC_QUERY, sheet('csv'));
      const res2 = await ask('mk-trk3', { message: 'make a csv of the intercompany entries', division: 'all', renders: MAKE, turnId: newTurnId() }, { sse: true });
      const stream = res2.chunks.join('');
      ok('the event stream carries a `made` event with the card', /event: made\ndata: \{[^\n]*"format":"csv"/.test(stream), stream.slice(0, 300));
      makeScript(IC_QUERY, null);
      const res3 = await ask('mk-trk3', { message: 'show the intercompany entries', division: 'all', renders: ['query', 'library'], turnId: newTurnId() });
      ok('a turn that made none: no `made` in the body', res3.body && res3.body.ok && !('made' in res3.body), J(Object.keys(res3.body || {})));
    });

    await part('the model\'s copy', async () => {
      makeScript(IC_QUERY, null);
      await ask('mk-trk3', { message: 'show the intercompany entries', division: 'all', renders: ['query'], turnId: newTurnId() });
      const without = allResults().find(x => x.name === 'query_data');
      makeScript(IC_QUERY, null);
      await ask('mk-trk3', { message: 'show the intercompany entries', division: 'all', renders: ['query', 'make'], turnId: newTurnId() });
      const withMake = allResults().find(x => x.name === 'query_data');
      ok('the model\'s copy of a query_data result is the same byte for byte with \'make\' claimed', without && withMake
        && J(without.content) === J(withMake.content) && !/"made"|heldAll|totalsHeld/.test(J(withMake.content)), J([without && without.content, withMake && withMake.content]).slice(0, 300));
    });

    // ── 3. Nothing held is in a file, every format ─────────────────────────
    section('3. Every format: a figure the level does not show is never in the bytes');
    await part('formats', async () => {
      makeScript({ dataset: 'intercompany_billing', columns: ['date', 'source', 'customer_total'] }, sheet('xlsx'));
      const r1 = await ask('mk-trk1', { message: 'make a spreadsheet of the intercompany charges', division: 'all', renders: MAKE, turnId: newTurnId() });
      const qr = allResults().find(x => x.name === 'query_data');
      const mr = allResults().find(x => x.name === 'make_document');
      ok('Trucking level 1: the charge question is refused, so there is no result to make a table from',
        qr && /Customer charge needs level 3/.test(String(qr.content)) && mr && /There is no result "q1" this turn/.test(String(mr.content)) && !(r1.body && r1.body.made), J([qr, mr]));
      ok('…and nothing was stored for it', !(await q('SELECT 1 FROM mathis_made_drafts WHERE owner_id = $1', [IDS['mk-trk1']])).length);
      for (const format of ['pdf', 'xlsx', 'csv', 'docx']) {
        makeScript(IC_QUERY, sheet(format));
        const res = await ask('mk-trk3', { message: `make a ${format} of the intercompany entries`, division: 'all', renders: MAKE, turnId: newTurnId() });
        const d = res.body && res.body.made && res.body.made[0];
        const buf = d && await bytesOf('mk-trk3', d.id);
        const txt = buf ? await textOf(buf, format) : '';
        ok(`Trucking level 3, ${format}: made; its own entry's charge printed, the Dust Control one "Not shown at your level"; the planted figures nowhere`,
          buf && !leaks(buf) && txt.includes('Not shown at your level') && /1,?500/.test(txt), J(d || (res.body && res.body.error)));
      }
      for (const format of ['xlsx', 'docx']) {
        makeScript(DUST_QUERY, sheet(format, 'Dust billing'));
        const r2 = await ask('mk-dust2', { message: `make a ${format} of dust billing`, division: 'all', renders: MAKE, turnId: newTurnId() });
        const d2 = r2.body && r2.body.made && r2.body.made[0];
        const b2 = d2 && await bytesOf('mk-dust2', d2.id);
        ok(`Dust Control level 2, ${format}: the invoice total on the line billed through Intercompany is held, not in the bytes`,
          b2 && !leaks(b2) && (await textOf(b2, format)).includes('Not shown at your level'), J(d2 || r2.body));
        makeScript(DUST_QUERY, sheet(format, 'Dust billing'));
        const r3 = await ask('mk-dust3', { message: `make a ${format} of dust billing`, division: 'all', renders: MAKE, turnId: newTurnId() });
        const d3 = r3.body && r3.body.made && r3.body.made[0];
        const b3 = d3 && await bytesOf('mk-dust3', d3.id);
        ok(`Dust Control level 3, ${format}: the same invoice total is printed`, b3 && /1,?234/.test(await textOf(b3, format)), J(d3 || r3.body));
      }
      // Break: what a maker reading at full would print. The check above sees it.
      makeScript(IC_QUERY, sheet('xlsx'));
      const rf = await ask('mk-full', { message: 'make a spreadsheet of the intercompany entries', division: 'all', renders: MAKE, turnId: newTurnId() });
      const df = rf.body && rf.body.made && rf.body.made[0];
      const bf = df && await bytesOf('mk-full', df.id);
      ok('break: the same file read at full holds the planted 1,234 and "Test Driver A" (the check catches it)', bf && leaks(bf), J(df));
    });

    await part('Turf and Paving', async () => {
      makeScript({ dataset: 'jobs', columns: ['division', 'job', 'net_profit'] }, sheet('docx', 'Net profit by job'));
      const res = await ask('mk-turfpav', { message: 'make a word file of net profit by job', division: 'all', renders: MAKE, turnId: newTurnId() });
      const d = res.body && res.body.made && res.body.made[0];
      const txt = d ? await textOf(await bytesOf('mk-turfpav', d.id), 'docx') : '';
      ok('Turf level 3 and Paving level 2: Turf\'s job only, and "Not included: Paving — …" under the table',
        txt.includes('Job 1001 Maple Park Fields') && !txt.includes('Job 2002 Cedar Lot') && /Not included: Paving — Net profit/.test(txt), txt.slice(0, 500));
      const row = d && await madeRow(d.id);
      ok('…its keys carry the query\'s fields, net_profit among them', row && row.made_keys.some(k => /^q:jobs:/.test(k.key) && (k.detail.fields || []).includes('net_profit')), J(row && row.made_keys));
    });

    // ── 4. The made keys ────────────────────────────────────────────────────
    section('4. The made keys: never lowered, never a marker');
    await part('keys', async () => {
      makeScript({ dataset: 'dust_billing', columns: ['date', 'customer'] }, sheet('xlsx', 'Dust lines'));
      const a = await ask('mk-dust3', { message: 'make a spreadsheet of dust lines', division: 'all', renders: MAKE, turnId: newTurnId() });
      makeScript(DUST_QUERY, sheet('xlsx', 'Dust lines'));
      const b = await ask('mk-dust3', { message: 'make a spreadsheet of dust lines with totals', division: 'all', renders: MAKE, turnId: newTurnId() });
      const ra = await madeRow(a.body.made[0].id), rb = await madeRow(b.body.made[0].id);
      const ka = ra.made_keys.find(k => /^q:dust_billing:/.test(k.key)), kb = rb.made_keys.find(k => /^q:dust_billing:/.test(k.key));
      ok('Dust Control level 3: q:dust_billing:dust:full, with the query\'s fields', kb && kb.key === 'q:dust_billing:dust:full' && kb.detail.fields.includes('invoice_total'), J(kb));
      ok('…a column added changes the fields, not the tier', ka && kb && ka.key === kb.key && !ka.detail.fields.includes('invoice_total'), J([ka, kb]));
      ok('…made_from_tier is full', rb.made_from_tier === 'full');
      const dust1 = await authzOf('mk-dust1');
      ok('…and a Dust Control level 1 reader does not meet it', share.meets(kb, dust1, { owner: false, live: null }) === false);
      // The second turn in the first conversation: the first answer is replayed.
      makeScript(null, { format: 'docx', title: 'Note on the entries', kind: 'memo', blocks: [{ type: 'paragraph', text: 'As discussed.' }] });
      const c = await ask('mk-trk3', { message: 'make a word memo of that', division: 'all', renders: MAKE, turnId: newTurnId(), threadId: firstThread });
      const rc = c.body && c.body.made && await madeRow(c.body.made[0].id);
      ok('an earlier answer replayed into the turn: its keys are in the made keys, never the inhref marker',
        rc && rc.made_keys.some(k => /^q:intercompany_billing:/.test(k.key)) && !rc.made_keys.some(k => /^(inhref|ver):/.test(k.key)), J(rc && rc.made_keys));
      ok('…and the card does not say "words only" (it carries an answer)', c.body.made[0].madeFrom !== 'Made from your words only', J(c.body.made[0]));
    });

    // Direct: the turn's own state, built as the chat builds it.
    async function turnFor(as, o = {}) {
      const authz = await authzOf(as);
      const threadId = o.threadId || Number((await q('INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, $3) RETURNING id', [CO, authz.userId, 'all']))[0].id);
      const ledger = share.newLedger({ ownerId: authz.userId, authz });
      const c = { sql, companyCode: CO, authz, division: null, previews: true, browses: true, turnResults: [] };
      for (const input of o.queries || []) {
        const call = ledger.call();
        const out = await quiet(() => require(root('api/lib/mathis-data')).runQuery(c, input));
        call.took(out);
        if (out && out.digest && out.made) c.turnResults.push({ handle: `q${c.turnResults.length + 1}`, dataset: out.digest.dataset, made: out.made, digest: out.digest });
      }
      if (o.act) ledger.act(true, []);
      c.makeTurn = { startedAt: Date.now(), wallBudgetMs: 280000, now: () => Date.now(), ledger, attachments: o.attachments || [],
        replayedAnswerIds: o.replayed || [], historyIds: [], threadId, turnId: newTurnId(), planTurn: Boolean(o.planTurn), sink: null, made: false,
        message: o.message || 'make a file', question: o.message || 'make a file', focusDivisions: [], pageDivision: null };
      return c;
    }
    const words = { format: 'docx', title: 'A note', kind: 'memo', blocks: [{ type: 'paragraph', text: 'Thanks for the help this week.' }] };

    await part('keys, direct', async () => {
      const w = await quiet(async () => dm.run(await turnFor('mk-trk3'), words));
      ok('a file of words alone: keys only:<owner> (never empty), "Made from your words only"',
        w.draft && J(w.madeKeys) === J([{ key: `only:${IDS['mk-trk3']}` }]) && w.draft.madeFrom === 'Made from your words only', J(w));
      const act = await quiet(async () => dm.run(await turnFor('mk-trk3', { queries: [IC_QUERY], act: true }), sheet('xlsx')));
      ok('an action card in the turn: only:<owner> among the keys, the card says it is the maker\'s only',
        act.draft && act.madeKeys.some(k => k.key === `only:${IDS['mk-trk3']}`) && act.draft.ownerOnly === true, J(act.madeKeys));
      const letter = await quiet(async () => dm.run(await turnFor('mk-trk3', { queries: [IC_QUERY], message: 'write a letter to Test Customer One about the hauls' }),
        { format: 'docx', title: 'Letter', kind: 'letter', blocks: [{ type: 'paragraph', text: 'Dear customer,' }, { type: 'table', handle: 'q1', columns: ['date', 'source'] }] }));
      ok('a letter after a lookup: its keys are the lookup\'s (non-empty), and it is for outside', letter.draft && letter.madeKeys.some(k => /^q:intercompany_billing:/.test(k.key))
        && letter.draft.forOutside === true, J(letter));
      const docId = Number((await q(`INSERT INTO mathis_library_docs (company_code, owner_id, visibility, division, min_level, title, filename, kind, size_bytes, part_count, status)
        VALUES ($1, $2, 'division', 'trucking', 'basic', 'Haul rates memo', 'haul-rates.pdf', 'document', 10, 1, 'ready') RETURNING id`, [CO, IDS['mk-trk3']]))[0].id);
      const withDoc = await quiet(async () => dm.run(await turnFor('mk-trk3', { attachments: [{ id: docId, title: 'Haul rates memo' }] }), words));
      ok('an attached library document: its doc: key, and the card says the file includes words from it',
        withDoc.draft && withDoc.madeKeys.some(k => k.key === `doc:${docId}`) && J(withDoc.draft.includesWordsFrom) === J(['Haul rates memo'])
          && withDoc.draft.madeFrom !== 'Made from your words only', J(withDoc));
      // A turn's ledger already holds every query's keys: the made keys hold them all.
      const big = await turnFor('mk-trk3', { queries: [IC_QUERY, { dataset: 'intercompany_billing', columns: ['date', 'hours'] }] });
      const before = big.makeTurn.ledger._records().filter(r => !/^(inhref|ver):/.test(r.key)).map(r => r.key);
      const m = await quiet(() => dm.run(big, sheet('xlsx')));
      ok('the made keys hold every key the turn read before it', m.draft && before.length > 0 && before.every(k => m.madeKeys.some(x => x.key === k)), J([before, m.madeKeys]));

      // Breaks on a replayed answer that carries an inhref marker.
      const thread = Number((await q('INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, $3) RETURNING id', [CO, IDS['mk-dust3'], 'all']))[0].id);
      const qm = Number((await q("INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded) VALUES ($1, 'user', 'dust lines?', 'all', 1, TRUE) RETURNING id", [thread]))[0].id);
      const am = Number((await q("INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded) VALUES ($1, 'assistant', 'Two lines.', 'all', 1, TRUE) RETURNING id", [thread]))[0].id);
      const keyRow = (mid, ref, key, detail) => q('INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key, detail) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
        [mid, thread, CO, ref, key, detail ? JSON.stringify(detail) : null]);
      await keyRow(qm, 'ver', `ver:${share.LEDGER_VERSION}`);
      await keyRow(am, 'ver', `ver:${share.LEDGER_VERSION}`);
      await keyRow(am, 'd1', 'q:dust_billing:dust:full', { fields: ['date', 'customer', 'invoice_total'] });
      await keyRow(am, 'inh', `inhref:${am - 1000}`);
      const replayC = () => turnFor('mk-dust3', { threadId: thread, replayed: [am] });
      const good = await quiet(async () => dm.sourcesOf(await replayC()));
      ok('the replayed answer\'s key is in, at its own tier and fields; no marker', good.keys.some(k => k.key === 'q:dust_billing:dust:full' && k.detail.fields.includes('invoice_total'))
        && !good.keys.some(k => /^(inhref|ver):/.test(k.key)), J(good.keys));
      const copying = variant("if (!x || !isStr(x.key) || isMarker(x.key)) continue;", 'if (!x || !isStr(x.key)) continue;');
      const bad = await quiet(async () => copying.sourcesOf(await replayC()));
      ok('break: copying the markers puts inhref: into the made keys (caught)', bad.keys.some(k => /^inhref:/.test(k.key)), J(bad.keys));
      const lowering = variant("let keys = share.mergeKeys(recs).map(r => Object.assign({ key: r.key },", "let keys = share.mergeKeys(recs).map(r => Object.assign({ key: r.key.replace(/:full$/, ':basic') },");
      const low = await quiet(async () => lowering.sourcesOf(await replayC()));
      const dust1 = await authzOf('mk-dust2');
      const lowKey = low.keys.find(k => /^q:dust_billing:/.test(k.key));
      ok('break: a lowered key lets a Dust Control level 2 reader meet it (caught)', lowKey && share.meets(lowKey, dust1, { owner: false, live: null }) === true
        && share.meets(good.keys.find(k => /^q:dust_billing:/.test(k.key)), dust1, { owner: false, live: null }) === false, J(lowKey));
    });

    // ── 5. Plan turns ───────────────────────────────────────────────────────
    section('5. A plan turn\'s file: every money cell "[price left out]"');
    await part('plans', async () => {
      const priced = r => r.draft && r.draft.pricesLeftOut === true;
      const viaTool = await quiet(async () => dm.run(await turnFor('mk-trk3', { queries: [IC_QUERY], planTurn: true }), sheet('docx')));
      const t1 = viaTool.draft ? await textOf(await bytesOf('mk-trk3', viaTool.draft.id), 'docx') : '';
      ok('a plan tool called this turn: the charge column reads "[price left out]", no dollar figure', priced(viaTool) && t1.includes('[price left out]') && !/\$\d/.test(t1), t1.slice(0, 400));
      // A plan set read on a message older than the replayed twenty.
      const planDoc = Number((await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
          content_type, kind, size_bytes, part_count, status, pages)
        VALUES ($1, $2, 'Owner', 'private', NULL, 'basic', 'Sample plan set', 'Sample plan set.pdf', 'application/pdf', 'plans', 1000, 0, 'ready', 2) RETURNING id`,
      [CO, IDS['mk-trk3']]))[0].id);
      const oldThread = async key => {
        const thread = Number((await q('INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, $3) RETURNING id', [CO, IDS['mk-trk3'], 'all']))[0].id);
        const old = Number((await q("INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded) VALUES ($1, 'assistant', 'An old answer.', 'all', 1, TRUE) RETURNING id", [thread]))[0].id);
        await q("INSERT INTO mathis_turn_sources (message_id, thread_id, company_code, ref, source_key) VALUES ($1, $2, $3, 'd1', 'lib'), ($1, $2, $3, 'd1', $5), ($1, $2, $3, 'ver', $4)",
          [old, thread, CO, `ver:${share.LEDGER_VERSION}`, key]);
        for (let i = 0; i < 24; i++) await q("INSERT INTO mathis_messages (thread_id, role, content, division, turn_no, sources_recorded) VALUES ($1, $2, 'x', 'all', $3, FALSE)", [thread, i % 2 ? 'assistant' : 'user', 2 + Math.floor(i / 2)]);
        return thread;
      };
      const oldPlan = await quiet(async () => dm.run(await turnFor('mk-trk3', { queries: [IC_QUERY], threadId: await oldThread(`doc:${planDoc}`) }), sheet('xlsx')));
      ok('a plan set read on a message too old to be replayed: prices left out', priced(oldPlan), J(oldPlan));
      // `lib` alone is a library search or browse, not a plan read.
      const libOnly = await quiet(async () => dm.run(await turnFor('mk-trk3', { queries: [IC_QUERY], threadId: await oldThread('n:trucking') }), sheet('xlsx')));
      ok('`lib` alone on an earlier message (a library search): prices kept', libOnly.draft && !libOnly.draft.pricesLeftOut, J(libOnly.draft));
      // A replayed answer with no keys.
      const t2 = Number((await q('INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, $3) RETURNING id', [CO, IDS['mk-trk3'], 'all']))[0].id);
      const bare = Number((await q("INSERT INTO mathis_messages (thread_id, role, content, division) VALUES ($1, 'assistant', 'An old answer.', 'all') RETURNING id", [t2]))[0].id);
      const replayBare = await quiet(async () => dm.run(await turnFor('mk-trk3', { queries: [IC_QUERY], threadId: t2, replayed: [bare] }), sheet('xlsx')));
      ok('a replayed answer with no keys: prices left out, and the file is the maker\'s only', priced(replayBare)
        && replayBare.madeKeys.some(k => k.key === `only:${IDS['mk-trk3']}`), J(replayBare.madeKeys));
      // A document whose kind cannot be read (not there).
      const lost = await quiet(async () => dm.run(await turnFor('mk-trk3', { queries: [IC_QUERY], attachments: [{ id: 987654321, title: 'Gone' }] }), sheet('xlsx')));
      ok('a document whose kind cannot be read: prices left out', priced(lost), J(lost.draft));
      const plain = await quiet(async () => dm.run(await turnFor('mk-trk3', { queries: [IC_QUERY] }), sheet('xlsx')));
      ok('…and an ordinary turn keeps its prices', plain.draft && !plain.draft.pricesLeftOut);
    });

    await part('plans, through the chat', async () => {
      const steps = first => [{ tools: [first] }, { tools: [{ name: 'query_data', input: IC_QUERY }] }, { tools: [{ name: 'make_document', input: sheet('xlsx') }] }, { text: 'Here it is.' }];
      const turn = async first => {
        const s = steps(first);
        script = (body, i) => s[i] || { text: 'Done.' };
        const res = await ask('mk-trk3', { message: 'make a spreadsheet of the intercompany entries', division: 'all', renders: ['query', 'library', 'plans', 'make'], turnId: newTurnId() });
        const card = res.body && res.body.made && res.body.made[0];
        const buf = card ? await bytesOf('mk-trk3', card.id) : null;
        return { card, txt: buf ? await textOf(buf, 'xlsx') : '', names: allResults().map(r => r.name) };
      };
      const searched = await turn({ name: 'search_library', input: { query: 'haul rates' } });
      ok('a library search this turn (its `lib` key) is not a plan read: the charge prints', searched.names.includes('search_library') && searched.card
        && !searched.card.pricesLeftOut && searched.txt.includes('| Trucking | 1500 |') && !searched.txt.includes('[price left out]'), J([searched.names, searched.card, searched.txt.slice(0, 300)]));
      // No plan set to list: the plan tool's own mark is the only sign.
      await q("DELETE FROM mathis_library_docs WHERE company_code = $1 AND kind = 'plans'", [CO]);
      const listed = await turn({ name: 'plan_sets', input: {} });
      const listing = allResults().find(r => r.name === 'plan_sets');
      ok('a plan tool this turn, even one that found no set: "[price left out]", no dollar figure', listed.names.includes('plan_sets')
        && listing && !/"id":\s*\d/.test(J(listing.content)) && listed.card
        && listed.card.pricesLeftOut === true && listed.txt.includes('[price left out]') && !/\$\d/.test(listed.txt), J([listed.names, listed.card, listed.txt.slice(0, 300)]));
    });

    await part('a refused file is not a gap', async () => {
      const gaps = async () => q('SELECT detail FROM mathis_gaps WHERE company_code = $1', [CO]);
      const before = (await gaps()).length;
      makeScript(IC_QUERY, { format: 'docx', title: 'Hauls', kind: 'report', blocks: [{ type: 'paragraph', text: 'About 4,321 tons this week.' }, { type: 'table', handle: 'q1' }] });
      await ask('mk-trk3', { message: 'make a word file of the intercompany entries', division: 'all', renders: MAKE, turnId: newTurnId() });
      const r = allResults().find(x => x.name === 'make_document');
      const after = await gaps();
      ok('make_document refusing the model\'s words: an error to the model', r && r.is_error === true && /4,321/.test(J(r.content)), J(r));
      ok('…and no gap noted, nor the figure the model wrote kept anywhere', after.length === before && !J(after).includes('4,321'), J(after));
    });

    // ── 6. The gate ─────────────────────────────────────────────────────────
    section('6. Make words do not open the purchase-order tools on a console that claims \'make\'');
    await part('gate', async () => {
      script = () => ({ text: 'ok' });
      // The make line sent in the turn's own text (docs8 F1: a console
      // without the claim is told a reload lets them ask for the file).
      const cannotMake = i => /from before Mathis could make files here, so it cannot make one\. Reloading the page lets them ask for a PDF, Excel, Word or CSV file\./.test(J((sent[i] || {}).messages || []));
      const anyMakeLine = i => /make a file|make files here|Files are made in the Mathis console/.test(J((sent[i] || {}).messages || []));
      await ask('mk-turfpav', { message: 'make a spreadsheet of last week\'s truck tickets', division: 'all', renders: ['query', 'library', 'action', 'make'], turnId: newTurnId() });
      const withMake = toolNames(0);
      const withMakeLine = cannotMake(0) || anyMakeLine(0);
      await ask('mk-turfpav', { message: 'make a spreadsheet of last week\'s truck tickets', division: 'all', renders: ['query', 'library', 'action'], turnId: newTurnId() });
      const without = toolNames(0);
      const withoutLine = cannotMake(0);
      ok('with \'make\': make_document, and no purchase-order tool', withMake.includes('make_document') && !withMake.some(n => /^propose_purchase_order/.test(n)), withMake.join(','));
      ok('…and no make line at all (docs8 A\'s make help is for a console without the claim; F1: one with it gets none)', !withMakeLine);
      // Without the claim the words read as before C: docs8 A's make help, no
      // purchase-order tool, no make_document, and the make line (F1: reload).
      ok('without: as before (A\'s make help: no purchase-order tool, no make_document, the line)', !without.some(n => /^propose_purchase_order/.test(n)) && !without.includes('make_document') && withoutLine, without.join(','));
      await ask('mk-turfpav', { message: 'add a delivery to PO-0120 and make a pdf', division: 'all', renders: ['query', 'library', 'action', 'make'], turnId: newTurnId() });
      const both = toolNames(0);
      ok('words that name an order keep its tools with \'make\' claimed: "add a delivery to PO-0120 and make a pdf"',
        both.includes('make_document') && both.some(n => /^propose_purchase_order/.test(n)), both.join(','));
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
