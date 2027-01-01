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
 *     earlier; with two or more earlier files (the owner's call, 26
 *     December) Mathis asks "Which of the files you sent earlier?" with one
 *     button a file, newest first, by title (and file name where titles
 *     repeat), never guessing one: the button's "file #<id>" counts only once
 *     the user's own words carry it, a model naming another file is refused,
 *     a file deleted or made private between the question and the answer is
 *     refused unnamed, a file that can no longer be read is no button, more
 *     files than buttons says how many and that a name can be typed, a file
 *     on the message is filed as before, an older console asks the same, and
 *     the library filing and share cards ask and keep the request's words,
 *     also when the model sends only the file with the button (the folder
 *     "Specs", "Share it with Turf, level 1 and up. Put it in my Drawings
 *     folder.", the Documents job and folder; a question saved before this
 *     is answered as before); only the user's newest pick counts (a model
 *     sending the pick they moved away from is refused), and words since the
 *     pick that name the other file ("sorry, I meant the west gate one") ask
 *     again, while a level answer's number ("level 1 and up") names no file; a
 *     file asked to be made and filed ("make a PDF of the open POs and attach
 *     it to PO-0118") offers no filing tool and makes no card for the
 *     earlier file, unless the filing words name it (docs9 F1);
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
  await q('UPDATE mathis_library_folders SET parent_id = NULL WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]);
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
const MK_OLD = 'This copy of the Mathis page is from before Mathis could make files here, so it cannot make one. Reloading the page lets them ask for a PDF, Excel, Word or CSV file. Until then you can write the text in your answer, and a table drawn under your answer (when they ask to see the rows) can be copied as CSV.';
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

// T(A)-4 as the owner set it (26 December, "Use recommendations"): with two
// or more files sent earlier in the conversation and the words pointing at
// one ("upload this", "file it", "the file"), Mathis asks "Which of the files
// you sent earlier?" with one button a file, newest first, never guessing
// one and never refusing. A button sends "file #<id>", which counts only once
// the user's own words carry it, and the file is read again then.
async function earlierWhich() {
  section('T(A)-4 (the owner\'s call, 26 December): two earlier files, Mathis asks which');
  const FULL = CONSOLE.concat(['places', 'po-file', 'make', 'tags']);
  const UPLOAD = 'upload this to the Office folder in General / Non-Job documents';
  const OFFICE = { job: 'General / Non-Job', folder: 'Office' };
  const docsCall = ref => (body, i) => (i === 0
    ? { tools: [{ name: 'propose_file_to_documents', input: Object.assign({}, OFFICE, { files: [ref] }) }], stop: 'tool_use' }
    : { text: 'Noted.', stop: 'end_turn' });
  const needsOf = r => ((r.body && r.body.proposals) || []).find(p => p && p.status === 'needs') || null;
  const cardOf = r => ((r.body && r.body.proposals) || []).find(p => p && p.status === 'proposed') || null;
  const said = () => JSON.stringify(toolResults());
  const choicesOf = n => (n && n.needs && n.needs.choices ? n.needs.choices : []).map(c => ({ label: c.label, value: c.value }));
  // Each file sent on its own message, oldest first.
  async function threadWith(user, ids, renders) {
    script = () => ({ text: 'Got it.', stop: 'end_turn' });
    let thread = null;
    for (const id of ids) {
      const r = await ask(user, Object.assign({ message: 'here is a file', attachments: [id], renders: renders || FULL }, thread ? { threadId: thread } : {}));
      thread = thread || (r.body && r.body.threadId);
    }
    return thread;
  }
  const filedId = c => (c && c.files && c.files.length === 1 ? Number(c.files[0].libraryId) : null);

  const a = await libDoc('turf.two', 'north-fence.png', 'North fence.');
  const b = await libDoc('turf.two', 'south-fence.png', 'South fence.');
  const t = await threadWith('turf.two', [a, b]);
  script = docsCall({ earlier: 'this' });
  const r1 = await ask('turf.two', { message: UPLOAD, threadId: t, renders: FULL });
  const n1 = needsOf(r1);
  ok('"this" with two earlier files: the question "Which of the files you sent earlier?", never a refusal', r1.statusCode === 200 && n1
    && n1.kind === 'docs.file' && n1.needs.question === 'Which of the files you sent earlier?' && !toolResults().some(x => x.is_error), [r1.body, said()]);
  ok('  one button a file, newest first, each by its title, each sending "file #<id>"',
    JSON.stringify(choicesOf(n1)) === JSON.stringify([{ label: 'south-fence.png', value: `file #${b}` }, { label: 'north-fence.png', value: `file #${a}` }]), choicesOf(n1));
  ok('  no card, and nothing prepared while it asks', !cardOf(r1) && (await q('SELECT 1 FROM project_documents WHERE company_code = $1', [CO])).length === 0, r1.body);
  ok('  the model is told the question and the buttons in their words (never an id)', /QUESTION FOR THE USER \(no card was made\): Which of the files you sent earlier\?/.test(said())
    && /Choices: south-fence\.png \| north-fence\.png/.test(said()) && !new RegExp(`file #${a}|file #${b}`).test(said()), said());

  // The button: its value sent as typed; the model sends it back as the earlier file.
  script = docsCall({ earlier: `file #${a}` });
  const r2 = await ask('turf.two', { message: `file #${a}`, threadId: t, renders: FULL });
  const c2 = cardOf(r2);
  ok('the button for north-fence.png pressed: the card files that file into General / Non-Job \u203a Office, nothing asked again', c2 && c2.kind === 'docs.file'
    && filedId(c2) === a && /Office/.test(JSON.stringify(c2)) && !needsOf(r2), r2.body.proposals || r2.body);

  // The model sending its first words ("this") again with the answer: the file the button named.
  script = docsCall({ earlier: 'this' });
  const r3 = await ask('turf.two', { message: UPLOAD, threadId: t, renders: FULL });
  ok('asked again for a new request (an earlier answer is never carried to a new request)', needsOf(r3) && !cardOf(r3), r3.body.proposals || r3.body);
  script = docsCall({ earlier: 'this' });
  const r4 = await ask('turf.two', { message: `file #${b}`, threadId: t, renders: FULL });
  ok('  the model sends "this" again with the answer "file #<south>": the card is for south-fence.png', filedId(cardOf(r4)) === b, r4.body.proposals || r4.body);
  // ...or the id itself, as a library id.
  script = docsCall({ earlier: 'this' });
  await ask('turf.two', { message: UPLOAD, threadId: t, renders: FULL });
  script = docsCall({ library_id: a });
  const r4b = await ask('turf.two', { message: `file #${a}`, threadId: t, renders: FULL });
  ok('  or sends the id as a library id: the card is for the file the button named', filedId(cardOf(r4b)) === a, [r4b.body.proposals, said()]);

  // A file the user did not pick is never taken: the model naming the other one.
  script = docsCall({ earlier: 'this' });
  await ask('turf.two', { message: UPLOAD, threadId: t, renders: FULL });
  script = docsCall({ earlier: `file #${a}` });
  const r5 = await ask('turf.two', { message: `file #${b}`, threadId: t, renders: FULL });
  ok('the model naming north-fence.png while the user pressed south-fence.png: "not a file the user picked", no card', !cardOf(r5)
    && /is not a file the user picked\. Ask them which file\./.test(said()), [r5.body.proposals, said()]);
  script = docsCall({ library_id: a });
  const r5b = await ask('turf.two', { message: `file #${b}`, threadId: t, renders: FULL });
  ok('  nor as a library id: refused as a file that cannot be opened, no card', !cardOf(r5b) && /not one you can open/.test(said()), [r5b.body.proposals, said()]);
  // A typed request that carries no pick names no file either.
  script = docsCall({ earlier: `file #${a}` });
  const r5c = await ask('turf.two', { message: UPLOAD, threadId: t, renders: FULL });
  ok('  a model that makes up "file #<id>" on a request: refused, no card', !cardOf(r5c) && /is not a file the user picked/.test(said()), [r5c.body.proposals, said()]);

  section('T(A)-4: a file deleted or made unreadable between the question and the answer');
  script = docsCall({ earlier: 'this' });
  const r6 = await ask('turf.two', { message: UPLOAD, threadId: t, renders: FULL });
  ok('the question, two buttons', choicesOf(needsOf(r6)).length === 2, r6.body.proposals);
  await q('UPDATE mathis_library_docs SET deleted_at = NOW() WHERE id = $1', [a]);
  script = docsCall({ earlier: `file #${a}` });
  const r7 = await ask('turf.two', { message: `file #${a}`, threadId: t, renders: FULL });
  ok('north-fence.png moved to the trash, then its button pressed: "That file is no longer one you can open.", no card', !cardOf(r7)
    && /That file is no longer one you can open\. Nothing was prepared\./.test(said()), [r7.body.proposals, said()]);
  ok('  the file is never named to the model or the user, and the other file is never put in its place', !/north-fence/.test(said())
    && !/north-fence|south-fence/.test(JSON.stringify(r7.body.proposals || [])) && (await q('SELECT 1 FROM project_documents WHERE company_code = $1', [CO])).length === 0, said());
  script = docsCall({ earlier: 'this' });
  const r7b = await ask('turf.two', { message: `file #${a}`, threadId: t, renders: FULL });
  ok('  the same with the model sending "this" again', !cardOf(r7b) && /That file is no longer one you can open\./.test(said()), [r7b.body.proposals, said()]);

  // A colleague's file shared with Turf, sent here, then made private by its owner.
  const sh = await libDoc('turf.one', 'gate-plan.png', 'Gate plan.');
  await q("UPDATE mathis_library_docs SET visibility = 'division', division = 'turf', min_level = 'basic' WHERE id = $1", [sh]);
  const own = await libDoc('turf.two', 'post-plan.png', 'Post plan.');
  const t2 = await threadWith('turf.two', [own, sh]);
  script = docsCall({ earlier: 'this' });
  const r8 = await ask('turf.two', { message: UPLOAD, threadId: t2, renders: FULL });
  ok('a colleague\'s file shared with Turf and sent here is one of the buttons', choicesOf(needsOf(r8)).some(c => c.value === `file #${sh}`), choicesOf(needsOf(r8)));
  await q("UPDATE mathis_library_docs SET visibility = 'private', division = NULL WHERE id = $1", [sh]);
  script = docsCall({ earlier: `file #${sh}` });
  const r9 = await ask('turf.two', { message: `file #${sh}`, threadId: t2, renders: FULL });
  ok('  made private by its owner before the button was pressed: "That file is no longer one you can open.", no card, never named', !cardOf(r9)
    && /That file is no longer one you can open\./.test(said()) && !/gate-plan/.test(said()), [r9.body.proposals, said()]);

  section('T(A)-4: which files are buttons');
  // A file this login can no longer read is left off the buttons.
  const f1 = await libDoc('turf.two', 'plot-one.png', 'Plot one.');
  const f2 = await libDoc('turf.two', 'plot-two.png', 'Plot two.');
  const f3 = await libDoc('turf.two', 'plot-three.png', 'Plot three.');
  const t3 = await threadWith('turf.two', [f1, f2, f3]);
  await q('UPDATE mathis_library_docs SET deleted_at = NOW() WHERE id = $1', [f2]);
  script = docsCall({ earlier: 'this' });
  const r10 = await ask('turf.two', { message: UPLOAD, threadId: t3, renders: FULL });
  ok('three files sent earlier, one since moved to the trash: two buttons, never the one in the trash',
    JSON.stringify(choicesOf(needsOf(r10)).map(c => c.label)) === JSON.stringify(['plot-three.png', 'plot-one.png']) && !/plot-two/.test(said()), choicesOf(needsOf(r10)));

  // Titles that repeat: the file name tells them apart.
  const s1 = await libDocTitled('turf.two', 'site-a.png', 'Site photo', 'Site A.');
  const s2 = await libDocTitled('turf.two', 'site-b.png', 'Site photo', 'Site B.');
  const t4 = await threadWith('turf.two', [s1, s2]);
  script = docsCall({ earlier: 'this' });
  const r11 = await ask('turf.two', { message: UPLOAD, threadId: t4, renders: FULL });
  ok('two files titled "Site photo": each button is the title and its file name',
    JSON.stringify(choicesOf(needsOf(r11)).map(c => c.label)) === JSON.stringify(['Site photo \u00b7 site-b.png', 'Site photo \u00b7 site-a.png']), choicesOf(needsOf(r11)));

  // More files than buttons: how many, and that they can name it.
  const many = [];
  for (let i = 1; i <= 7; i++) many.push(await libDoc('turf.two', `yard-${i}.png`, `Yard ${i}.`));
  const t5 = await threadWith('turf.two', many.slice(0, 1));
  for (const id of many.slice(1)) {
    await q("INSERT INTO mathis_messages (thread_id, role, content, attachment_ids) VALUES ($1, 'user', 'here is a file', $2::jsonb)", [t5, JSON.stringify([id])]);
  }
  script = docsCall({ earlier: 'this' });
  const r12 = await ask('turf.two', { message: UPLOAD, threadId: t5, renders: FULL });
  const n12 = needsOf(r12);
  ok('seven files sent earlier: five buttons, the newest first, and the question says how many and that they can name one',
    n12 && n12.needs.question === 'Which of the files you sent earlier? You sent 7 files earlier; the 5 newest are shown. For another, type its name.'
      && JSON.stringify(choicesOf(n12).map(c => c.label)) === JSON.stringify(['yard-7.png', 'yard-6.png', 'yard-5.png', 'yard-4.png', 'yard-3.png']), n12 && n12.needs);
  script = docsCall({ earlier: 'yard-1.png' });
  const r13 = await ask('turf.two', { message: 'yard-1.png', threadId: t5, renders: FULL });
  ok('  the answer typed as a name the buttons did not show ("yard-1.png"): the card for that file', filedId(cardOf(r13)) === many[0], [r13.body.proposals, said()]);

  section('T(A)-4: files on this message, and an old console');
  const nw = await libDoc('turf.two', 'new-gate.png', 'New gate.');
  script = docsCall({ attached: 1 });
  const r14 = await ask('turf.two', { message: UPLOAD, threadId: t, renders: FULL, attachments: [nw] });
  ok('a file on this message with two files earlier: the card for the file on the message, nothing asked (as before)', filedId(cardOf(r14)) === nw && !needsOf(r14), r14.body.proposals || r14.body);
  // A console from before the places (it claims 'action' and 'files', not 'places'): the same question and answer.
  const o1 = await libDoc('turf.two', 'old-one.png', 'Old one.');
  const o2 = await libDoc('turf.two', 'old-two.png', 'Old two.');
  const t6 = await threadWith('turf.two', [o1, o2], CONSOLE);
  script = docsCall({ earlier: 'this' });
  const r15 = await ask('turf.two', { message: UPLOAD, threadId: t6, renders: CONSOLE });
  ok('an older console (no \'places\'): the same question, two buttons', choicesOf(needsOf(r15)).length === 2
    && needsOf(r15).needs.question === 'Which of the files you sent earlier?', r15.body.proposals || r15.body);
  script = docsCall({ earlier: `file #${o1}` });
  const r16 = await ask('turf.two', { message: `file #${o1}`, threadId: t6, renders: CONSOLE });
  ok('  its button answers it: the card for old-one.png', filedId(cardOf(r16)) === o1, [r16.body.proposals, said()]);

  section('T(A)-4: the library filing card and the share card, through the turn');
  await q(`INSERT INTO mathis_library_folders (company_code, owner_id, owner_name, name, visibility)
           VALUES ($1, $2, 'turf.two', 'Specs', 'private')`, [CO, IDS['turf.two']]);
  const l1 = await libDoc('turf.two', 'curb-one.png', 'Curb one.');
  const l2 = await libDoc('turf.two', 'curb-two.png', 'Curb two.');
  const t7 = await threadWith('turf.two', [l1, l2]);
  const libCall = input => (body, i) => (i === 0 ? { tools: [{ name: 'propose_library_filing', input }], stop: 'tool_use' } : { text: 'Noted.', stop: 'end_turn' });
  script = libCall({ file: { earlier: 'it' }, folder: 'Specs' });
  const r17 = await ask('turf.two', { message: 'file it in my library folder Specs', threadId: t7, renders: FULL });
  ok('"file it in my library folder Specs" with two earlier files: the question, two buttons', needsOf(r17) && needsOf(r17).kind === 'library.file'
    && JSON.stringify(choicesOf(needsOf(r17)).map(c => c.label)) === JSON.stringify(['curb-two.png', 'curb-one.png']), [r17.body.proposals, said()]);
  script = libCall({ file: { earlier: `file #${l1}` }, folder: 'Specs' });
  const r18 = await ask('turf.two', { message: `file #${l1}`, threadId: t7, renders: FULL });
  const c18 = cardOf(r18);
  ok('  the button: the library card for curb-one.png, into Specs', c18 && c18.kind === 'library.file' && /curb-one\.png/.test(JSON.stringify(c18.blocks))
    && /Specs/.test(JSON.stringify(c18.blocks)) && !/curb-two/.test(JSON.stringify(c18)), [r18.body.proposals, said()]);
  script = libCall({ file: { earlier: 'it' } });
  const r19 = await ask('turf.two', { message: 'share it with Turf, level 1 and up', threadId: t7, renders: FULL });
  ok('"share it with Turf, level 1 and up" with two earlier files: the question, never a refusal', needsOf(r19) && needsOf(r19).kind === 'library.file'
    && choicesOf(needsOf(r19)).length === 2 && !toolResults().some(x => x.is_error), [r19.body.proposals, said()]);
  script = libCall({ file: { earlier: `file #${l2}` } });
  const r20 = await ask('turf.two', { message: `file #${l2}`, threadId: t7, renders: FULL });
  const c20 = cardOf(r20);
  ok('  the button, the model leaving who out: the card for curb-two.png, Everyone in Turf Management, level 1 and up (the request\'s words kept)',
    c20 && c20.kind === 'library.file' && /curb-two\.png/.test(JSON.stringify(c20.blocks))
      && /"after":"Everyone in Turf Management, level 1 and up"/.test(JSON.stringify(c20.blocks)), [r20.body.proposals, said()]);
  ok('  nothing is shared until Confirm', (await q('SELECT visibility FROM mathis_library_docs WHERE id = ANY($1::bigint[])', [[l1, l2]])).every(x => x.visibility === 'private'));

  // Review F-P3: a button says only which file; the request's place and
  // who stand when the model sends the file alone on the answer.
  section('T(A)-4: the answer keeps the request\'s words when the model sends only the file');
  const rowAfter = (c, key) => {
    const m = c ? JSON.stringify(c.blocks || []).match(new RegExp(`"key":"${key}","label":"[^"]*","after":"([^"]*)"`)) : null;
    return m ? m[1] : null;
  };
  await q('UPDATE mathis_actions SET status = \'answered\' WHERE company_code = $1 AND status IN (\'proposed\', \'needs\')', [CO]);
  const l3 = await libDoc('turf.two', 'kerb-three.png', 'Kerb three.');
  const l4 = await libDoc('turf.two', 'kerb-four.png', 'Kerb four.');
  const t8 = await threadWith('turf.two', [l3, l4]);
  script = libCall({ file: { earlier: 'it' }, folder: 'Specs' });
  const r21 = await ask('turf.two', { message: 'file it in my library folder Specs', threadId: t8, renders: FULL });
  ok('"file it in my library folder Specs": the question', choicesOf(needsOf(r21)).length === 2, [r21.body.proposals, said()]);
  script = libCall({ file: { earlier: `file #${l3}` } });
  const r22 = await ask('turf.two', { message: `file #${l3}`, threadId: t8, renders: FULL });
  const c22 = cardOf(r22);
  ok('  the button, the model sending only the file: the card for kerb-three.png, into Specs (never the top of the library, never "Say who ... or which folder")',
    c22 && /kerb-three\.png/.test(JSON.stringify(c22.blocks)) && rowAfter(c22, 'folder') === 'Specs' && !/Say who/.test(said()), [r22.body.proposals, said()]);
  // Share and place in two sentences, into a folder Turf can read.
  await q(`INSERT INTO mathis_library_folders (company_code, owner_id, owner_name, name, visibility, division, min_level)
           VALUES ($1, $2, 'turf.two', 'Drawings', 'division', 'turf', 'basic')`, [CO, IDS['turf.two']]);
  const l5 = await libDoc('turf.two', 'walk-five.png', 'Walk five.');
  const l6 = await libDoc('turf.two', 'walk-six.png', 'Walk six.');
  const t9 = await threadWith('turf.two', [l5, l6]);
  const SHARE_PUT = 'Share it with Turf, level 1 and up. Put it in my Drawings folder.';
  script = libCall({ file: { earlier: 'it' }, folder: 'Drawings', who: 'division', division: 'Turf' });
  const r23 = await ask('turf.two', { message: SHARE_PUT, threadId: t9, renders: FULL });
  ok('"Share it with Turf, level 1 and up. Put it in my Drawings folder.": the question', choicesOf(needsOf(r23)).length === 2, [r23.body.proposals, said()]);
  script = libCall({ file: { earlier: `file #${l5}` } });
  const r24 = await ask('turf.two', { message: `file #${l5}`, threadId: t9, renders: FULL });
  const c24 = cardOf(r24);
  ok('  the button, the model sending only the file: walk-five.png into Drawings, Everyone in Turf Management, level 1 and up',
    c24 && /walk-five\.png/.test(JSON.stringify(c24.blocks)) && rowAfter(c24, 'folder') === 'Drawings'
      && rowAfter(c24, 'who') === 'Everyone in Turf Management, level 1 and up', [r24.body.proposals, said()]);
  // Division Documents: the job and folder stand.
  const d7 = await libDoc('turf.two', 'gate-seven.png', 'Gate seven.');
  const d8 = await libDoc('turf.two', 'gate-eight.png', 'Gate eight.');
  const t10 = await threadWith('turf.two', [d7, d8]);
  script = docsCall({ earlier: 'this' });
  const r25 = await ask('turf.two', { message: UPLOAD, threadId: t10, renders: FULL });
  ok('"upload this to the Office folder in General / Non-Job documents": the question', choicesOf(needsOf(r25)).length === 2, [r25.body.proposals, said()]);
  script = (body, i) => (i === 0 ? { tools: [{ name: 'propose_file_to_documents', input: { files: [{ earlier: `file #${d7}` }] } }], stop: 'tool_use' } : { text: 'Noted.', stop: 'end_turn' });
  const r26 = await ask('turf.two', { message: `file #${d7}`, threadId: t10, renders: FULL });
  const c26 = cardOf(r26);
  ok('  the button, the model sending only the file: the card files gate-seven.png into General / Non-Job \u203a Office', c26 && c26.kind === 'docs.file'
    && filedId(c26) === d7 && /Office/.test(JSON.stringify(c26)) && !needsOf(r26), [r26.body.proposals, said()]);
  // A question saved before this change (no request input on it) is answered as before.
  await q('UPDATE mathis_actions SET status = \'answered\' WHERE company_code = $1 AND status IN (\'proposed\', \'needs\')', [CO]);
  script = docsCall({ earlier: 'this' });
  const r27 = await ask('turf.two', { message: UPLOAD, threadId: t10, renders: FULL });
  const n27 = needsOf(r27);
  if (n27) await q("UPDATE mathis_actions SET card = card - '_input' WHERE id = $1", [n27.id]);
  script = docsCall({ earlier: `file #${d8}` });
  const r28 = await ask('turf.two', { message: `file #${d8}`, threadId: t10, renders: FULL });
  ok('  a question asked before this change: its button, the model sending the request again, still makes the card (no new refusal)', n27
    && filedId(cardOf(r28)) === d8, [r28.body.proposals, said()]);
  // Words typed with the button are the user's own: the model's input then is never filled from the request.
  script = libCall({ file: { earlier: 'it' }, folder: 'Specs' });
  await ask('turf.two', { message: 'file it in my library folder Specs', threadId: t8, renders: FULL });
  script = libCall({ file: { earlier: `file #${l4}` } });
  const r29 = await ask('turf.two', { message: `file #${l4}, at the top of my library`, threadId: t8, renders: FULL });
  ok('  an answer that says more than the button ("file #<id>, at the top of my library"): the model\'s input as sent, no folder filled in', !(cardOf(r29) && rowAfter(cardOf(r29), 'folder') === 'Specs'),
    [r29.body.proposals, said()]);

  // Review F-P2: only the user's newest pick counts.
  section('T(A)-4: the user picks one file, then the other');
  await q('UPDATE mathis_actions SET status = \'answered\' WHERE company_code = $1 AND status IN (\'proposed\', \'needs\')', [CO]);
  const SHARE2 = 'share it with Turf, level 2 and up';
  const TURF = { who: 'division', division: 'Turf' };
  const p1 = await libDoc('turf.two', 'north-post.png', 'North post.');
  const p2 = await libDoc('turf.two', 'south-post.png', 'South post.');
  const t11 = await threadWith('turf.two', [p1, p2]);
  script = libCall(Object.assign({ file: { earlier: 'it' } }, TURF));
  await ask('turf.two', { message: SHARE2, threadId: t11, renders: FULL });
  script = libCall(Object.assign({ file: { earlier: `file #${p1}` } }, TURF));
  const r30 = await ask('turf.two', { message: `file #${p1}`, threadId: t11, renders: FULL });
  ok('"share it with Turf, level 2 and up", north-post.png pressed: the level question', needsOf(r30) && needsOf(r30).needs.field === 'level', [r30.body.proposals, said()]);
  script = libCall(Object.assign({ file: { earlier: `file #${p2}` } }, TURF));
  const r31 = await ask('turf.two', { message: `file #${p2}`, threadId: t11, renders: FULL });
  ok('  then south-post.png pressed (the first question\'s button): the level question again', needsOf(r31) && needsOf(r31).needs.field === 'level', [r31.body.proposals, said()]);
  script = libCall(Object.assign({ file: { earlier: `file #${p1}` } }, TURF));
  const r32 = await ask('turf.two', { message: 'level 1 and up', threadId: t11, renders: FULL });
  ok('  the level answered, the model sending the first pick ("file #<north>"): "not the file the user picked last", no card', !cardOf(r32)
    && /is not the file the user picked last\. Ask them which file\./.test(said()), [r32.body.proposals, said()]);
  script = libCall(Object.assign({ file: { library_id: p1 } }, TURF));
  const r33 = await ask('turf.two', { message: 'level 1 and up', threadId: t11, renders: FULL });
  ok('  nor as a library id: no card for north-post.png', !(cardOf(r33) && /north-post/.test(JSON.stringify(cardOf(r33).blocks))), [r33.body.proposals, said()]);
  script = libCall(Object.assign({ file: { earlier: 'it' } }, TURF));
  const r34 = await ask('turf.two', { message: 'level 1 and up', threadId: t11, renders: FULL });
  ok('  "it": the card for south-post.png, the newest pick, Everyone in Turf Management, level 1 and up', cardOf(r34) && /south-post\.png/.test(JSON.stringify(cardOf(r34).blocks))
    && rowAfter(cardOf(r34), 'who') === 'Everyone in Turf Management, level 1 and up', [r34.body.proposals, said()]);

  // Review F-P1: words since the pick that name the other file ask again.
  section('T(A)-4: the user picks one file, then names the other in words');
  const e1 = await libDoc('turf.two', 'east-gate.png', 'East gate.');
  const e2 = await libDoc('turf.two', 'west-gate.png', 'West gate.');
  const t12 = await threadWith('turf.two', [e1, e2]);
  script = libCall(Object.assign({ file: { earlier: 'it' } }, TURF));
  await ask('turf.two', { message: SHARE2, threadId: t12, renders: FULL });
  script = libCall(Object.assign({ file: { earlier: `file #${e1}` } }, TURF));
  await ask('turf.two', { message: `file #${e1}`, threadId: t12, renders: FULL });
  const MEANT = 'sorry, I meant the west gate one, level 1 and up';
  script = libCall(Object.assign({ file: { earlier: `file #${e1}` } }, TURF));
  const r35 = await ask('turf.two', { message: MEANT, threadId: t12, renders: FULL });
  ok('east-gate.png pressed, then "sorry, I meant the west gate one, level 1 and up", the model sending "file #<east>": asked again, no card for east-gate.png',
    !cardOf(r35) && needsOf(r35) && needsOf(r35).needs.question === 'Which of the files you sent earlier?', [r35.body.proposals, said()]);
  script = libCall(Object.assign({ file: { earlier: 'it' } }, TURF));
  const r36 = await ask('turf.two', { message: MEANT, threadId: t12, renders: FULL });
  ok('  the model sending "it": asked again, never the older pick', !cardOf(r36) && needsOf(r36)
    && JSON.stringify(choicesOf(needsOf(r36)).map(c => c.label)) === JSON.stringify(['west-gate.png', 'east-gate.png']), [r36.body.proposals, said()]);
  script = libCall(Object.assign({ file: { earlier: `file #${e2}` } }, TURF));
  const r37 = await ask('turf.two', { message: `file #${e2}`, threadId: t12, renders: FULL });
  ok('  west-gate.png pressed: its card, Everyone in Turf Management, level 1 and up (the level answered in words kept)', cardOf(r37)
    && /west-gate\.png/.test(JSON.stringify(cardOf(r37).blocks)) && !/east-gate/.test(JSON.stringify(cardOf(r37).blocks))
    && rowAfter(cardOf(r37), 'who') === 'Everyone in Turf Management, level 1 and up', [r37.body.proposals, said()]);
  // A level answer's number is not a file's name: lot-2 picked, "level 1 and up" never asks about lot-1.
  const g1 = await libDoc('turf.two', 'lot-1.png', 'Lot one.');
  const g2 = await libDoc('turf.two', 'lot-2.png', 'Lot two.');
  const t13 = await threadWith('turf.two', [g1, g2]);
  script = libCall(Object.assign({ file: { earlier: 'it' } }, TURF));
  await ask('turf.two', { message: SHARE2, threadId: t13, renders: FULL });
  script = libCall(Object.assign({ file: { earlier: `file #${g2}` } }, TURF));
  await ask('turf.two', { message: `file #${g2}`, threadId: t13, renders: FULL });
  script = libCall(Object.assign({ file: { earlier: 'it' } }, TURF));
  const r38 = await ask('turf.two', { message: 'level 1 and up', threadId: t13, renders: FULL });
  ok('lot-2.png pressed, then the level button "level 1 and up": the card for lot-2.png, not asked again', cardOf(r38)
    && /lot-2\.png/.test(JSON.stringify(cardOf(r38).blocks)) && !needsOf(r38), [r38.body.proposals, said()]);
  script = null;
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
    await earlierWhich();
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
