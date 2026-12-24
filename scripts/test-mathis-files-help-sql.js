#!/usr/bin/env node
'use strict';
/**
 * Mathis never says it cannot upload (docs8 A), through the chat turn,
 * against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-files-help-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through api/ai/mathis.js in-process with a stand-in model that
 * records each request and answers from a script. The neon driver is swapped
 * for this pool. Nothing reaches the network: the model key below is a
 * placeholder the stub ignores, and no file is stored (only cards are
 * prepared).
 *
 * Covers:
 *   - T(A)-3: the screenshot's question with no file: the request carries
 *     the cached files sentence and "FILES THIS LOGIN CAN FILE" with the
 *     login's places, and offers no folder or link tool; the same lines for
 *     "can you upload files", "could you upload files for me?" and "save
 *     this file"; a field-only login gets "no Mathis library";
 *   - T(A)-4: "upload this to documents" with a file attached two messages
 *     back offers the filing tools, and the card resolves that file as
 *     earlier; with two earlier files no file is guessed; a file asked to be
 *     made and filed ("make a PDF of the open POs and attach it to
 *     PO-0118") offers no filing tool and makes no card for the earlier
 *     file, unless the filing words name it (docs9 F1);
 *   - T(A)-5 through the turn: Quarry, level 1, sales, the panel;
 *   - T(A)-7: "how do I upload a file to documents?" stays help and carries
 *     the line;
 *   - T(A)-make: the make line, no PO tool (docs8 F1: an old console is
 *     told a reload lets them ask for a file; the panel, that files are
 *     made in the console; a login with no library, that it cannot make
 *     one; a console that claims 'make', no make line, and make_document);
 *   - T(A)-ledger: a turn that carries the line records only:<owner>;
 *   - no line where it does not belong: someone else's thread, a plain
 *     question, a turn with a file on it, a turn whose thread could not be
 *     tied to the user;
 *   - review: a library file named as "the Gravel Spec document", "Acme's
 *     quote" or "the quote from Acme" keeps the filing tools; "approve
 *     PO-0120 and save it as a PDF" keeps the PO change tool beside the make
 *     line; reading questions after a file earlier in the thread offer no
 *     filing tool.
 *
 * Every name here is invented.
 */

const path   = require('path');
const crypto = require('crypto');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-files-help-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
// Filing cards check that the vault is set up; nothing is stored here.
process.env.S3_ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
process.env.S3_BUCKET = 'fct-test';
process.env.S3_ACCESS_KEY_ID = 'test';
process.env.S3_SECRET_ACCESS_KEY = 'test';
delete process.env.VERCEL_ENV;
global.fetch = async () => { throw new Error('no network in this test'); };

const pool = new Pool({ connectionString: URL_, max: 8 });
// A read made to fail once (the thread's ownership check), to see what a
// turn that could not be tied to the user's own thread is told.
let failOnce = null;
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (failOnce && failOnce.test(text)) { failOnce = null; throw new Error('read failed (test)'); }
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
      sent.push(body);
      const turn = script ? script(body, callIndex++) : { text: 'Noted.', stop: 'end_turn' };
      const gen = eventsFor(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt = require('jsonwebtoken');
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);

const CO = 'FILEHELP';
const TODAY = '2026-12-17';
const TOKENS = {};
const IDS = {};
const PEOPLE = {
  'turf.two':   { turf: 'level2' },
  'quarry.two': { quarry: 'level2' },
  'turf.one':   { turf: 'level1' },
  'turf.sales': { turf: 'sales' },
  'field.one':  { timesheet: 'level1' },
};

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_turn_sources WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Help Demo Co', '{turf,quarry,timesheet}')", [CO]);
  for (const [username, roles] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
                         VALUES ($1, $2, 'x', 'level1', $3) RETURNING id`, [username, CO, JSON.stringify(roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role: 'level1', divisionRoles: roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['mp']);
  await blob('fct_project_mp', { id: 'mp', 'project-name': 'Maple Park', 'job-number': '1001', bidItems: [] });
}

function PNG(n) { return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(n)]); }
async function libDoc(owner, filename, text) {
  const bytes = PNG(400);
  const r = await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
                       content_type, kind, size_bytes, sha256, part_count, status, text_chars)
                     VALUES ($1, $2, $3, 'private', NULL, 'basic', $4, $4, 'image/png', 'image', $5, $6, 1, 'ready', $7) RETURNING id`,
  [CO, IDS[owner], owner, filename, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), text.length]);
  const id = Number(r[0].id);
  await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, bytes]);
  await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, CO, text]);
  return id;
}

async function libDocTitled(owner, filename, title, text) {
  const id = await libDoc(owner, filename, text);
  await q('UPDATE mathis_library_docs SET title = $2 WHERE id = $1', [id, title]);
  return id;
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
let turnSeq = 0;
// The console's claims today (mathis.html), and the floating panel's.
const CONSOLE = ['query', 'library', 'open', 'preview', 'action', 'files', 'multi', 'browse'];
const PANEL = ['query', 'library', 'open', 'preview', 'action'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  const res = fakeRes();
  const req = { method: 'POST', query: {},
    body: Object.assign({ division: 'all', turnId: `turn-${Date.now().toString(36)}-${++turnSeq}`, today: TODAY, renders: CONSOLE }, body),
    headers: { authorization: 'Bearer ' + TOKENS[user], 'x-fct-page-rev': '99' } };
  await askHandler(req, res);
  return res;
}
const words = () => JSON.stringify(sent[0] || {});
const offered = () => ((sent[0] && sent[0].tools) || []).map(t => t.name).filter(n => /^propose_/.test(n));
// The per-turn context rides in the question (the last user message), never in the cached system prompt.
// (The handler adds each tool round to the same list, so the question is the
// last user message that has one, not the last user message.)
const questionOf = () => {
  const texts = ((sent[0] && sent[0].messages) || []).filter(m => m.role === 'user')
    .map(m => (typeof m.content === 'string' ? m.content
      : (m.content || []).map(b => (b && typeof b.text === 'string' ? b.text : '')).join('\n')))
    .filter(t => t.includes('\n\nQUESTION: '));
  return texts.length ? texts[texts.length - 1] : '';
};
// docs8 F1: the make lines, by widget and login (api/ai/mathis.js).
const MK_OLD = 'This copy of the Mathis page is from before Mathis could make files here, so it cannot make one. Reloading the page lets them ask for a PDF, Excel, Word or CSV file. Until then you can write the text in your answer, and a table drawn under your answer can be copied as CSV.';
const MK_PANEL = 'Files are made in the Mathis console (the Mathis page), where the file comes as a card to preview, download or save. Here you can write the text in your answer.';
const MK_NOLIB = 'This login has no Mathis library, so you cannot make a file (a PDF, Excel, Word or CSV file) here. You can write the text in your answer.';
const MAKE_ANY = /make a file|make files|cannot make one|Files are made/;
const toolResults = () => ((sent[sent.length - 1] && sent[sent.length - 1].messages) || [])
  .flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter(b => b && b.type === 'tool_result');
const lineOf = () => {
  const text = questionOf().split('\n\nQUESTION: ')[0];
  return text.split('\n').filter(l => /FILES THIS LOGIN CAN FILE|cannot put files|no Mathis library|files nothing|make a file|make files|Files are made|earlier in this conversation can still|their Mathis library as Only me|From the console this login|before files could be filed/.test(l));
};
const FILES_SENTENCE = 'Files: the paperclip, a paste or a drop on the question box uploads a file to the user\'s own library, private to them, and attaches it to the question.';
const NEVER = 'Never say you cannot upload or attach files, unless a line from this server says this login cannot';
const SCREENSHOT_ANSWER = 'I can only add folders and links here.';

async function screenshotTurn() {
  section('T(A)-3: the screenshot\'s question, no file');
  script = () => ({ text: SCREENSHOT_ANSWER, stop: 'end_turn' });
  const r = await ask('turf.two', { message: 'can you create a document and upload a file?' });
  const lines = lineOf();
  ok('answered', r.statusCode === 200, [r.statusCode, r.body && r.body.error]);
  ok('the request carries the cached files sentence and its never-say-cannot clause', words().includes(FILES_SENTENCE) && words().includes(NEVER));
  ok('  …and "FILES THIS LOGIN CAN FILE" with Turf orders and deliveries and Turf Documents',
    lines.some(l => /^FILES THIS LOGIN CAN FILE: onto purchase orders and their deliveries \(the order's paperclip\) in Turf Management; into a job's Documents \(its folders, or General \/ Non-Job\) in Turf Management\.$/.test(l)), lines);
  ok('  …the library line in the library\'s own words', lines.some(l => /their Mathis library as Only me, and they can share it from the library with Turf Management \(everyone there, sales included \/ level 1 and up\)\./.test(l)), lines);
  ok('  …the make line for "create a document" (this console claims no \'make\': the reload line)', lines.includes(MK_OLD), lines);
  ok('  …and no tool to change anything: no folder, link or filing tool', offered().length === 0, offered());
  const sysText = ((sent[0] && sent[0].system) || []).map(b => (b && b.text) || '').join('\n');
  ok('  …the line rides in the question, never in the cached system prompt', !/FILES THIS LOGIN|Turf Management/.test(sysText));
  ok('  …and no other division named in the line', !lines.join('\n').match(/Quarry|Paving|Kiewit|Mansio|Dust|Trucking/), lines);

  for (const m of ['can you upload files', 'could you upload files for me?', 'save this file']) {
    await ask('turf.two', { message: m });
    const l = lineOf();
    ok(`"${m}", no file: the files sentence and the FILES line, and no tool`, words().includes(FILES_SENTENCE)
      && l.some(x => /^FILES THIS LOGIN CAN FILE: /.test(x)) && offered().length === 0, { lines: l, offered: offered() });
  }

  await ask('field.one', { message: 'can you create a document and upload a file?' });
  const fl = lineOf();
  ok('a field-only login: the CHANGES clause and "no Mathis library", never a line saying it can attach or file',
    words().includes(NEVER) && fl.includes('This login has no Mathis library, so files cannot be attached here.')
      && !fl.some(l => /FILES THIS LOGIN|their Mathis library as Only me|can still be filed/.test(l)) && offered().length === 0, fl);
}

async function byLogin() {
  section('T(A)-5: the line by login, through the turn');
  await ask('quarry.two', { message: 'can you upload files' });
  const ql = lineOf();
  ok('L2 Quarry: Quarry orders and deliveries only, no Documents', ql.some(l => /^FILES THIS LOGIN CAN FILE: onto purchase orders and their deliveries \(the order's paperclip\) in Quarry\. No Documents for Quarry: orders and deliveries only\.$/.test(l))
    && !ql.some(l => /into a job's Documents|Turf/.test(l)), ql);
  for (const who of ['turf.one', 'turf.sales']) {
    await ask(who, { message: 'can you upload files' });
    const l = lineOf();
    ok(`${who}: the "cannot add files" line, and their library`, l.includes('This login cannot put files on purchase orders or in Documents: that takes level 2 or above in a division whose pages have them.')
      && l.some(x => /their Mathis library as Only me/.test(x)) && !l.some(x => /FILES THIS LOGIN/.test(x)), l);
  }
  await ask('turf.two', { message: 'can you upload files', renders: PANEL, listens: ['po', 'doc'] });
  const pl = lineOf();
  ok('the panel: filed from the Mathis console', pl.some(l => /^This is the Mathis panel, which files nothing: files are put on orders and deliveries or in a job's Documents from the Mathis console \(the Mathis page\)/.test(l))
    && !pl.some(l => /^FILES THIS LOGIN/.test(l)) && offered().length === 0, pl);
  await ask('turf.two', { message: 'can you upload files', renders: PANEL });
  const ol = lineOf();
  ok('a console from before filing (\'action\' without \'files\', no listens): this copy cannot file, reload; never the places',
    ol.some(l => /^This copy of the Mathis page is from before files could be filed here/.test(l)) && !ol.some(l => /FILES THIS LOGIN|From the console/.test(l)) && offered().length === 0, ol);
  await ask('turf.two', { message: 'can you upload files', renders: ['query', 'library', 'open'] });
  ok('a widget that changes nothing (no \'action\'): no files line, as before', lineOf().length === 0, lineOf());
}

async function helpAndMake() {
  section('T(A)-7 and T(A)-make');
  await ask('turf.two', { message: 'how do I upload a file to documents?' });
  ok('T(A)-7 "how do I upload a file to documents?": no tool, and the files line', offered().length === 0 && lineOf().some(l => /^FILES THIS LOGIN CAN FILE: /.test(l)), { o: offered(), l: lineOf() });
  for (const m of ['make me a spreadsheet of the open POs', 'Could you make me a spreadsheet of the open POs?']) {
    await ask('turf.two', { message: m });
    const l = lineOf();
    ok(`T(A)-make "${m}": no PO or family tool, and the make line (an old console: a reload lets them ask for the file)`, offered().length === 0
      && l.includes(MK_OLD), { o: offered(), l });
  }
  await ask('turf.two', { message: 'make a PO for Turf Job 1001, code 200, 10 tons of stone from Acme Supply' });
  ok('"make a PO ..." keeps the PO tools and gets no make line', offered().includes('propose_purchase_order') && !lineOf().some(l => MAKE_ANY.test(l)), { o: offered(), l: lineOf() });
  await ask('turf.two', { message: 'what jobs are open in turf?' });
  ok('a plain question gets no files line', lineOf().length === 0, lineOf());
}

// docs8 F1: the make line by widget and login, through the turn.
async function makeLines() {
  section('T(F)-help: the make line by widget and login');
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const M = 'make me a spreadsheet of the open POs';
  await ask('turf.two', { message: M, renders: PANEL, listens: ['po', 'doc'] });
  const pl = lineOf();
  ok('the panel: files are made in the Mathis console, as a card to preview, download or save; never the reload line',
    pl.includes(MK_PANEL) && !pl.includes(MK_OLD) && offered().length === 0, pl);
  const tools = () => ((sent[0] && sent[0].tools) || []).map(t => t.name);
  await ask('turf.two', { message: M, renders: CONSOLE.concat(['places', 'po-file', 'make']) });
  const cl = lineOf();
  ok('a console that claims \'make\', a login with a library: no make line at all, and make_document offered',
    !cl.some(l => MAKE_ANY.test(l)) && tools().includes('make_document'), { lines: cl, tools: tools() });
  ok('  …and no line about files either (nothing asked about filing)', cl.length === 0, cl);
  // SV (FM9): a make question that also asks about filing says the files lines, and still no make line.
  await ask('turf.two', { message: 'make a PDF of the open POs and attach it to PO-0118', renders: CONSOLE.concat(['places', 'po-file', 'make']) });
  const cf = lineOf();
  ok('  a console that claims \'make\', make words that also ask about filing: the files lines, and still no make line',
    cf.length > 0 && !cf.some(l => MAKE_ANY.test(l)), cf);
  await ask('field.one', { message: M, renders: CONSOLE.concat(['places', 'po-file', 'make']) });
  const fl = lineOf();
  ok('a console that claims \'make\', a field-only login (no library): told it cannot make a file here, and no make_document',
    fl.includes(MK_NOLIB) && !fl.includes(MK_OLD) && !fl.includes(MK_PANEL) && !tools().includes('make_document'), { lines: fl, tools: tools() });
  for (const [label, extra] of [['an old console', {}], ['the panel', { renders: PANEL, listens: ['po', 'doc'] }]]) {
    await ask('field.one', Object.assign({ message: M }, extra));
    const l = lineOf();
    ok(`  …the same login on ${label}: no library, never a reload or the console`, l.includes(MK_NOLIB) && !l.includes(MK_OLD) && !l.includes(MK_PANEL), l);
  }
}

async function earlierFiles() {
  section('T(A)-4: files attached earlier in the thread');
  const d = await libDoc('turf.two', 'gate-photo.png', 'A photo of a gate.');
  script = () => ({ text: 'Got it.', stop: 'end_turn' });
  const r1 = await ask('turf.two', { message: 'what is in this photo?', attachments: [d] });
  const thread = r1.body && r1.body.threadId;
  ok('a question with a file starts the thread', r1.statusCode === 200 && thread, [r1.statusCode, r1.body && r1.body.error]);
  await ask('turf.two', { message: 'thanks', threadId: thread });
  const offeredNow = [];
  script = (body, i) => {
    if (i === 0) offeredNow.push(...(body.tools || []).map(t => t.name));
    return i === 0
      ? { tools: [{ name: 'propose_file_to_documents', input: { files: [{ earlier: 'this' }] } }], stop: 'tool_use' }
      : { text: 'Which job?', stop: 'end_turn' };
  };
  const r3 = await ask('turf.two', { message: 'upload this to documents', threadId: thread });
  ok('"upload this to documents" with nothing on this turn and a file two messages back: the filing tools',
    offeredNow.includes('propose_file_to_documents') && offeredNow.includes('propose_attach_to_purchase_order'), offeredNow.filter(n => /^propose_/.test(n)));
  ok('  …and the earlier-files line', lineOf().includes('Files attached earlier in this conversation can still be filed (name them as earlier).'), lineOf());
  const p3 = r3.body && r3.body.proposals && r3.body.proposals[0];
  ok('  the card asks which job first (never guessed)', p3 && p3.status === 'needs' && /Which job's Documents/.test(JSON.stringify(p3)), p3 || r3.body);
  // The answers, each sent back as the button sends it; the model calls the tool again with them.
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_file_to_documents', input: { job: 'General / Non-Job', files: [{ earlier: 'this' }] } }], stop: 'tool_use' }
    : { text: 'Which folder?', stop: 'end_turn' };
  const r4 = await ask('turf.two', { message: 'General / Non-Job', threadId: thread });
  const p4 = r4.body && r4.body.proposals && r4.body.proposals[0];
  ok('  then which folder', p4 && p4.status === 'needs' && /Which folder/.test(JSON.stringify(p4)), p4 || r4.body);
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_file_to_documents', input: { job: 'General / Non-Job', folder: 'Office', files: [{ earlier: 'this' }] } }], stop: 'tool_use' }
    : { text: 'Ready to file.', stop: 'end_turn' };
  const r5 = await ask('turf.two', { message: 'Office', threadId: thread });
  const p5 = r5.body && r5.body.proposals && r5.body.proposals[0];
  ok('  then the card files the earlier file, by its id, into General / Non-Job > Office', p5 && p5.status === 'proposed'
    && p5.files && p5.files.length === 1 && Number(p5.files[0].libraryId) === d, p5 || r5.body);

  section('T(A)-4: two earlier files, none guessed');
  const a = await libDoc('turf.two', 'north-fence.png', 'North fence.');
  const b = await libDoc('turf.two', 'south-fence.png', 'South fence.');
  script = () => ({ text: 'Got it.', stop: 'end_turn' });
  const s1 = await ask('turf.two', { message: 'what is in this photo?', attachments: [a] });
  const t2 = s1.body.threadId;
  await ask('turf.two', { message: 'and this one?', attachments: [b], threadId: t2 });
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_file_to_documents', input: { job: 'General / Non-Job', folder: 'Office', files: [{ earlier: 'this' }] } }], stop: 'tool_use' }
    : { text: 'Which file?', stop: 'end_turn' };
  const s3 = await ask('turf.two', { message: 'upload this to the Office folder in General / Non-Job documents', threadId: t2 });
  const results = toolResults();
  const said = JSON.stringify(results);
  ok('"this" with two earlier files: the tool says "No file sent earlier in this conversation matches that." and nothing is prepared',
    results.length === 1 && results[0].is_error === true && /No file sent earlier in this conversation matches that\. Nothing was prepared\./.test(said), results);
  ok('  …no card, and no file named to the model or the user', s3.statusCode === 200 && !(s3.body.proposals || []).length
    && !/north-fence|south-fence/.test(said) && !/north-fence|south-fence/.test(JSON.stringify(s3.body)), s3.body);

  // docs9 F1: "it" beside a file asked to be made is that file, never the
  // one file attached earlier: no filing tool, and a model that calls one
  // anyway gets no card. Filing words that name the earlier file still file it.
  section('docs9 F1: a file asked to be made and filed, with one file earlier in the thread');
  const gp = await libDoc('turf.two', 'gate-photo-2.png', 'Another photo of a gate.');
  script = () => ({ text: 'Got it.', stop: 'end_turn' });
  const m1 = await ask('turf.two', { message: 'what is in this photo?', attachments: [gp] });
  const t3 = m1.body.threadId;
  const MAKE_LINE = MK_OLD;
  for (const m of ["make a PDF of last week's tickets and file it in General / Non-Job documents, Office folder",
    'make a PDF of the open POs and attach it to PO-0118', 'can you create a document and upload a file?']) {
    const seen = [];
    script = (body, i) => {
      if (i === 0) seen.push(...(body.tools || []).map(t => t.name));
      return i === 0
        ? { tools: [{ name: 'propose_file_to_documents', input: { job: 'General / Non-Job', folder: 'Office', files: [{ earlier: 'it' }] } }], stop: 'tool_use' }
        : { text: 'That file cannot be made here.', stop: 'end_turn' };
    };
    const r = await ask('turf.two', { message: m, threadId: t3 });
    const lines = lineOf();
    ok(`"${m}" with gate-photo-2.png earlier: no filing tool offered`, r.statusCode === 200 && !seen.some(n => /^propose_/.test(n)), seen.filter(n => /^propose_/.test(n)));
    ok('  …a call made anyway makes no card, so the earlier photo is never filed for "it"', !(r.body.proposals || []).length
      && !/gate-photo-2/.test(JSON.stringify(r.body.proposals || [])), r.body.proposals);
    ok('  …and the make line is said', lines.includes(MAKE_LINE), lines);
  }
  const seen = [];
  script = (body, i) => {
    if (i === 0) seen.push(...(body.tools || []).map(t => t.name));
    return i === 0
      ? { tools: [{ name: 'propose_file_to_documents', input: { job: 'General / Non-Job', folder: 'Office', files: [{ earlier: 'gate-photo-2.png' }] } }], stop: 'tool_use' }
      : { text: 'Ready to file the photo; the PDF cannot be made here.', stop: 'end_turn' };
  };
  const named = await ask('turf.two', { message: 'make a PDF of the open POs and file gate-photo-2.png in General / Non-Job documents, Office folder', threadId: t3 });
  const pn = named.body && named.body.proposals && named.body.proposals[0];
  ok('"... and file gate-photo-2.png in ..." names the earlier file: the filing tools, and the card files it', seen.includes('propose_file_to_documents')
    && pn && pn.status === 'proposed' && pn.files && pn.files.length === 1 && Number(pn.files[0].libraryId) === gp, pn || named.body);
}

async function reviewTurns() {
  section('Review: named files, a PO change beside a file asked for, reading questions after a file');
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await libDocTitled('turf.two', 'gravel-spec.png', 'Gravel Spec', 'Gravel spec sheet.');
  for (const m of ['can you attach the Gravel Spec document to PO-0120?', 'can you attach Acme\'s quote to PO-0120?', 'can you attach the quote from Acme to PO-0120?']) {
    await ask('turf.two', { message: m });
    ok(`"${m}", nothing attached: both filing tools, as at ref (a library file found by its name)`,
      offered().includes('propose_attach_to_purchase_order') && offered().includes('propose_file_to_documents'), offered());
  }
  await ask('turf.two', { message: 'approve PO-0120 and save it as a PDF' });
  ok('"approve PO-0120 and save it as a PDF": the PO change tool, and the make line for the PDF',
    offered().includes('propose_purchase_order_change') && lineOf().includes(MK_OLD), { o: offered(), l: lineOf() });

  const d = await libDoc('turf.two', 'kerb-photo.png', 'A photo of a kerb.');
  const r1 = await ask('turf.two', { message: 'what is in this photo?', attachments: [d] });
  const thread = r1.body && r1.body.threadId;
  for (const m of ['where did my upload go?', 'read my upload and tell me the total tons', 'Mathis, did you file it in Permits already?',
    'put it in context: how much did we spend on the order?']) {
    await ask('turf.two', { message: m, threadId: thread });
    ok(`"${m}" after a file earlier in the thread: no filing tool and no earlier-files line`, offered().length === 0
      && !lineOf().some(l => /earlier in this conversation can still/.test(l)), { o: offered(), l: lineOf() });
  }
  await ask('turf.two', { message: 'ok, attach it to PO-0120', threadId: thread });
  ok('"ok, attach it to PO-0120" in the same thread: the filing tools', offered().includes('propose_attach_to_purchase_order'), offered());

  section('Review: the files line only in the user\'s own thread');
  failOnce = /SELECT id FROM mathis_threads/;
  const rf = await ask('turf.two', { message: 'can you upload files', threadId: thread });
  ok('a turn whose thread could not be tied to this user: answered, with no files line and no tool', rf.statusCode === 200 && failOnce === null
    && sent.length > 0 && lineOf().length === 0 && offered().length === 0, { status: rf.statusCode, l: lineOf(), o: offered(), failed: failOnce === null });
  failOnce = null;
}

async function ledgerAndBounds() {
  section('T(A)-ledger, and where the line is not said');
  script = () => ({ text: 'Use the paperclip.', stop: 'end_turn' });
  const r = await ask('turf.two', { message: 'can you upload files' });
  const thread = r.body.threadId;
  const keys = await q(`SELECT s.source_key FROM mathis_turn_sources s JOIN mathis_messages m ON m.id = s.message_id
                        WHERE s.thread_id = $1 AND m.role = 'assistant' AND s.ref = 'act'`, [thread]);
  ok('a turn that carries the files line records only:<owner> (ref act)', keys.some(k => k.source_key === `only:${IDS['turf.two']}`), keys);
  const r2 = await ask('turf.two', { message: 'what jobs are open in turf?' });
  const k2 = await q(`SELECT s.source_key FROM mathis_turn_sources s JOIN mathis_messages m ON m.id = s.message_id
                      WHERE s.thread_id = $1 AND m.role = 'assistant' AND s.ref = 'act'`, [r2.body.threadId]);
  ok('  …and a plain turn records no act key, as before', k2.length === 0, k2);
  const d = await libDoc('turf.two', 'invoice-1001.png', 'Invoice 1001.');
  await ask('turf.two', { message: 'save this file to documents', attachments: [d] });
  ok('a file on this turn with filing words: the filing tools and no files line (it is being filed)', offered().includes('propose_file_to_documents') && lineOf().length === 0, { o: offered(), l: lineOf() });
}

(async () => {
  try {
    await setUp();
    await screenshotTurn();
    await byLogin();
    await helpAndMake();
    await makeLines();
    await earlierFiles();
    await reviewTurns();
    await ledgerAndBounds();
  } catch (err) {
    failed++;
    console.error('\nUNEXPECTED', err && err.stack || err);
  } finally {
    await cleanUp().catch(() => {});
    await pool.end().catch(() => {});
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
